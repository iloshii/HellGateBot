"use strict";
/* 控制中枢：账号/方案存储、/api/*、日志、仪表盘静态服务 */
const http = require("node:http");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");

const HOST = "127.0.0.1";
const UPSTREAM = "http://dy.dygame.net/h5/";
const LOG_LIMIT = 500;

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}
/* 深合并：对象递归，数组整体替换 */
function deepMerge(base, patch) {
  if (!isObj(patch)) return patch === undefined ? clone(base) : clone(patch);
  const out = isObj(base) ? clone(base) : {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === "__proto__") continue;
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : clone(v);
  }
  return out;
}
function newId(prefix) {
  return prefix + require("node:crypto").randomBytes(4).toString("hex");
}
function send(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": buf.length
  });
  res.end(buf);
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve(null);
      try {
        resolve(JSON.parse(text));
      } catch (e) {
        reject(new Error("invalid json"));
      }
    });
    req.on("error", reject);
  });
}
function isStr(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function isLocalApiRequest(req) {
  const host = HOST + ":" + req.socket.localPort;
  const { origin, "sec-fetch-site": site } = req.headers;
  return req.headers.host === host && (origin === undefined || origin === "http://" + host) &&
    (site === undefined || site === "same-origin" || site === "none");
}

function loadJsonSync(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function copyRecovery(file, reason) {
  const copy = file + "." + reason + "-" + newId("");
  fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
  return copy;
}

function loadStore(file, key) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  if (isObj(doc) && Array.isArray(doc[key]) && doc[key].every((item) => isObj(item) && isStr(item.id))) {
    return doc;
  }
  copyRecovery(file, "corrupt");
  return null;
}

function startHub(opts) {
  const dataDir = opts.dataDir;
  const dashboardPath = opts.dashboardPath;
  const defaultPath = path.join(__dirname, "rules.default.json");
  const logsDir = path.join(dataDir, "logs");
  const accountsFile = path.join(dataDir, "accounts.json");
  const profilesFile = path.join(dataDir, "profiles.json");
  fs.mkdirSync(logsDir, { recursive: true });

  let controller = opts.controller || {};
  let onAccountsChanged = opts.onAccountsChanged || (() => {});

  /* ---------- 状态 ---------- */
  let accountsDirty = false;
  let profilesDirty = false;
  const accountsDoc = loadStore(accountsFile, "accounts");
  const profileDoc = loadStore(profilesFile, "profiles");

  let accounts = accountsDoc && accountsDoc.accounts;
  let selectedId = (accountsDoc && accountsDoc.selectedId) || null;
  let profiles = profileDoc && profileDoc.profiles;

  const status = new Map(); // id -> stopped|starting|running|error
  const states = new Map(); // id -> last bot state
  const picked = new Map(); // id -> { counts, log } 跨页面重启累计
  const picksFile = path.join(dataDir, "pickups.json");
  let picksSaveTimer = null;
  (function loadPicks() {
    try {
      const j = loadJsonSync(picksFile, null);
      if (j && typeof j === "object") {
        for (const k of Object.keys(j)) {
          const v = j[k];
          if (v && typeof v === "object" && v.log && v.counts) picked.set(k, v);
        }
      }
    } catch (e) { /* 忽略损坏文件 */ }
  })();
  function savePicksSoon() {
    if (picksSaveTimer) return;
    picksSaveTimer = setTimeout(() => {
      picksSaveTimer = null;
      const obj = {};
      for (const [k, v] of picked) obj[k] = v;
      try { persist({ file: picksFile, data: obj }); } catch {}
    }, 3000);
  }
  function mergePickups(id, st) {
    if (!st || !Array.isArray(st.pickups) || !st.pickups.length) return;
    const cur = picked.get(id) || { counts: {}, log: [] };
    const seen = new Set(cur.log.map((x) => String(x.t) + "|" + x.name));
    let added = false;
    for (const x of st.pickups) {
      if (!x || !x.name || !isFinite(x.t)) continue;
      const key = String(x.t) + "|" + x.name;
      if (seen.has(key)) continue;
      seen.add(key);
      cur.log.push({ t: x.t, name: x.name });
      cur.counts[x.name] = (cur.counts[x.name] || 0) + 1;
      added = true;
    }
    if (!added) return;
    if (cur.log.length > 500) cur.log.splice(0, cur.log.length - 500);
    picked.set(id, cur);
    savePicksSoon();
  }
  const lastSeen = new Map();
  const versions = new Map();
  const controls = new Map(); // id -> {run, reloadPage, resumeVersion}
  const visibles = new Map(); // id -> 窗口是否可见
  const logBuf = new Map(); // id -> [{seq,t,level,msg}]
  const logFiles = new Map();
  let seq = 0;
  let serverCfg = null;

  function bump(id) {
    versions.set(id, (versions.get(id) || 1) + 1);
  }
  function versionOf(id) {
    if (!versions.has(id)) versions.set(id, 1);
    return versions.get(id);
  }
  function controlOf(id) {
    if (!controls.has(id)) controls.set(id, { run: true, reloadPage: false, resumeVersion: 0 });
    return controls.get(id);
  }
  function setRun(id, run) {
    const c = controlOf(id);
    c.run = run;
    if (run) c.resumeVersion++;
    return c;
  }
  function statusOf(id) {
    return status.get(id) || "stopped";
  }
  function accountById(id) {
    return accounts.find((a) => a.id === id) || null;
  }
  function profileById(id) {
    return profiles.find((p) => p.id === id) || null;
  }
  function profileFor(a) {
    return profileById(a.profileId) || profileById("default") || profiles[0] || null;
  }

  /* ---------- 首启种子 ---------- */
  const defaults = loadJsonSync(defaultPath, { farm: {}, rules: [], settings: {} });
  if (!profiles || profiles.length === 0) {
    profiles = [
      {
        id: "default",
        name: "默认方案",
        description: "内置默认方案",
        farm: clone(defaults.farm || {}),
        rules: clone(defaults.rules || []),
        settings: clone(defaults.settings || {}),
        updatedAt: Date.now()
      }
    ];
    profilesDirty = true;
  }
  if (!profiles.some((p) => p.id === "default")) {
    profiles.unshift({
      id: "default",
      name: "默认方案",
      description: "内置默认方案",
      farm: clone(defaults.farm || {}),
      rules: clone(defaults.rules || []),
      settings: clone(defaults.settings || {}),
      updatedAt: Date.now()
    });
    profilesDirty = true;
  }
  /* 新账号默认所有勾选项都不勾选：挂机/战斗/拾取/药品/规则全部关闭 */
  function offAccountOverrides() {
    const defProfile = profiles.find((p) => p.id === "default");
    const srcRules = clone((defProfile && defProfile.rules) || defaults.rules || []);
    return {
      farm: {
        enabled: false,
        fight: false,
        skipElite: false,
        pickup: false,
        pickupBooks: false,
        pickupGems: false,
        route: [],
        routeMode: "stay",
        potions: { hp: { enabled: false }, mp: { enabled: false } }
      },
      rules: (Array.isArray(srcRules) ? srcRules : []).map((r) => (isObj(r) ? { ...r, enabled: false } : r))
    };
  }
  if (!accounts) {
    accounts = [];
    selectedId = null;
    accountsDirty = true;
  }
  for (const a of accounts) {
    if (!a.overrides || !isObj(a.overrides)) a.overrides = {};
    if (typeof a.enabled !== "boolean") a.enabled = false;
    if (typeof a.headless !== "boolean") a.headless = true;
    if (!a.profileId) a.profileId = "default";
    if (!versions.has(a.id)) versions.set(a.id, 1);
  }

  /* 旧内置模板里的「默认技能自动切换」迁移为默认关闭（只命中从未改过的模板值） */
  (function migrateSkillAuto() {
    const isLegacy = (sk) => sk && sk.auto === true && sk.default === "霜冻之星" &&
      Array.isArray(sk.map) && sk.map.length === 1 &&
      sk.map[0] && sk.map[0].monster === "牛头人" && sk.map[0].skill === "冰雹术";
    for (const p of profiles) {
      if (p && p.farm && isLegacy(p.farm.skills)) {
        p.farm.skills = { ...p.farm.skills, auto: false };
        profilesDirty = true;
      }
    }
    for (const a of accounts) {
      const sk = a && a.overrides && a.overrides.farm && a.overrides.farm.skills;
      if (isLegacy(sk)) {
        a.overrides.farm.skills = { ...sk, auto: false };
        accountsDirty = true;
      }
    }
  })();

  /* ---------- 落盘 ---------- */
  function removeTemp(file) {
    try { fs.unlinkSync(file); } catch {}
  }

  function persist(...documents) {
    // These small local writes and their rollback complete before another route can see the changes.
    const staged = documents.map((doc) => ({ ...doc, tmp: doc.file + "." + newId("") + ".tmp" }));
    const first = staged[0];
    let backup;
    let firstCommitted = false;
    let rollbackFailed = false;
    try {
      for (const { tmp, data } of staged) {
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", flag: "wx" });
      }
      if (staged.length > 1) {
        try { backup = copyRecovery(first.file, "rollback"); }
        catch (e) { if (e.code !== "ENOENT") throw e; }
      }
      for (const { file, tmp } of staged) {
        fs.renameSync(tmp, file);
        if (file === first.file) firstCommitted = true;
      }
    } catch (e) {
      if (staged.length > 1 && firstCommitted) {
        try {
          if (backup) fs.renameSync(backup, first.file);
          else fs.unlinkSync(first.file);
        } catch (restoreError) {
          rollbackFailed = true;
          first.publish();
          logLine("system", "error", "恢复存储失败 " + (backup || first.file) + ": " + restoreError.message);
        }
      }
      logLine("system", "error", "持久化失败: " + e.message);
      throw new Error(rollbackFailed ? "storage rollback failed" : "storage write failed", { cause: e });
    } finally {
      for (const { tmp } of staged) removeTemp(tmp);
      if (backup && !rollbackFailed) removeTemp(backup);
    }
    for (const { publish } of staged) publish?.();
  }

  function accountDocument(next, nextSelectedId = selectedId, changed = []) {
    return {
      file: accountsFile,
      data: { accounts: next, selectedId: nextSelectedId },
      publish() {
        accounts = next;
        selectedId = nextSelectedId;
        for (const a of changed) bump(a.id);
      }
    };
  }

  function profileDocument(next) {
    return { file: profilesFile, data: { profiles: next }, publish: () => { profiles = next; } };
  }

  function saveAccount(a, configChanged = true) {
    const next = accounts.slice();
    const index = accounts.findIndex((x) => x.id === a.id);
    if (index === -1) next.push(a);
    else next[index] = a;
    persist(accountDocument(next, selectedId, configChanged ? [a] : []));
  }

  /* ---------- 日志 ---------- */
  function logLine(acct, level, msg) {
    const entry = { seq: ++seq, t: Date.now(), level: level || "info", msg: String(msg) };
    if (!logBuf.has(acct)) logBuf.set(acct, []);
    const arr = logBuf.get(acct);
    arr.push(entry);
    if (arr.length > LOG_LIMIT) arr.splice(0, arr.length - LOG_LIMIT);
    try {
      const day = new Date().toISOString().slice(0, 10);
      const key = acct + "-" + day;
      if (logFiles.get(acct) !== key) logFiles.set(acct, key);
      fs.appendFileSync(
        path.join(logsDir, key + ".log"),
        new Date(entry.t).toISOString() + " [" + entry.level + "] " + entry.msg + "\n"
      );
    } catch {}
    return entry;
  }

  /* ---------- 有效配置 ---------- */
  function effectiveConfig(a) {
    const p = profileFor(a) || {};
    const base = { farm: p.farm || {}, rules: p.rules || [], settings: p.settings || {} };
    const merged = deepMerge(base, a.overrides || {});
    return {
      farm: merged.farm || {},
      rules: Array.isArray(merged.rules) ? merged.rules : [],
      settings: merged.settings || {}
    };
  }

  /* 完整有效配置:方案 + 本地覆盖 + 默认值补全,用于导出和保存为方案 */
  function completeConfig(a) {
    const eff = effectiveConfig(a);
    return {
      farm: deepMerge(clone(defaults.farm || {}), eff.farm || {}),
      rules: Array.isArray(eff.rules) ? eff.rules : clone(defaults.rules || []),
      settings: deepMerge(clone(defaults.settings || {}), eff.settings || {})
    };
  }

  /* ---------- 服务器表（ser 校验） ---------- */
  async function loadServerCfg() {
    const cacheFile = path.join(dataDir, "serverCfg.json");
    try {
      const r = await fetch(UPSTREAM + "resource/config/serverCfg.json", {
        signal: AbortSignal.timeout(8000)
      });
      if (r.ok) {
        serverCfg = await r.json();
        await fsp.writeFile(cacheFile, JSON.stringify(serverCfg, null, 2));
        return;
      }
    } catch {}
    const cached = loadJsonSync(cacheFile, null);
    if (cached) serverCfg = cached;
  }
  function canonSer(v) {
    const s = isStr(v) ? String(v).trim() : "";
    return /^ser\d+$/i.test(s) ? s.toLowerCase() : s;
  }
  function serValid(ser) {
    if (!isStr(ser)) return false;
    const s = canonSer(ser);
    /* 区服表之外的新服/通行证区服也能保存，不再写死 serverCfg 里的那几项 */
    if (/^ser\d+$/i.test(s)) return true;
    if (!serverCfg) return true; // 拿不到服务器表时不阻断（日志提示）
    return Object.prototype.hasOwnProperty.call(serverCfg, s);
  }

  /* ---------- 账号输出 ---------- */
  function accountView(a) {
    const st0 = states.get(a.id) || null;
    const agg = picked.get(a.id);
    const st = st0
      ? Object.assign({}, st0, agg ? { pickups: agg.log.slice(-100), pickupCounts: agg.counts } : {})
      : (agg ? { pickups: agg.log.slice(-100), pickupCounts: agg.counts } : null);
    return {
      id: a.id,
      label: a.label,
      ser: a.ser,
      serverName: serName(a.ser) || a.ser || "",
      enabled: !!a.enabled,
      headless: !!a.headless,
      profileId: a.profileId,
      status: statusOf(a.id),
      visible: !!visibles.get(a.id),
      state: st,
      lastSeen: lastSeen.get(a.id) || null
    };
  }
  function notify() {
    try {
      onAccountsChanged(accounts.map((a) => ({ ...a })));
    } catch (e) {
      logLine("system", "error", "账号变更回调失败: " + e.message);
    }
  }

  /* ---------- 校验 ---------- */
  /* 支持「一个链接代表一个账号」：?uid=&pwd=&ser=（也认 _uid/_pwd/_ser、u/p/s、user/pass 等别名） */
  function parseAccountUrl(raw) {
    const out = {};
    if (!isStr(raw) || !raw.trim()) return out;
    let u;
    try {
      u = new URL(raw.trim(), "http://dy.dygame.net");
    } catch (e) {
      return out;
    }
    const pick = (q, keys) => {
      for (const k of keys) {
        const v = q.get(k);
        if (v && v.trim()) return v.trim();
      }
      return "";
    };
    out.uid = pick(u.searchParams, ["uid", "_uid", "u", "user", "account", "name", "nick", "userid", "user_id"]);
    out.pwd = pick(u.searchParams, ["pwd", "_pwd", "p", "pass", "password", "pw"]);
    out.ser = pick(u.searchParams, ["ser", "_ser", "s", "server", "zone"]);
    out.label = pick(u.searchParams, ["label", "_label", "nick", "name"]);
    if (!out.uid && u.hash && u.hash.length > 1) {
      const h = new URLSearchParams(u.hash.slice(1));
      out.uid = out.uid || (h.get("uid") || h.get("_uid") || "");
      out.pwd = out.pwd || (h.get("pwd") || h.get("_pwd") || "");
      out.ser = out.ser || (h.get("ser") || h.get("_ser") || "");
    }
    return out;
  }
  /* 通行证链接（card.php/cardh.php?...action=passport）本身不带 uid：
     服务端拉一次页面，从里面的「进入游戏」链接里取出 _uid/_pwd/_ser */
  function passportLinks(html, raw) {
    const links = [];
    const pattern = /<a\b[^>]*href\s*=\s*(['"])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
    for (const match of html.matchAll(pattern)) {
      const href = match[2].replace(/&amp;/g, "&");
      const label = match[3].replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim();
      if (!/_ser=/i.test(href) || !/(index\.html|game_url=)/i.test(href)) continue;
      links.push({ href: new URL(href, raw).href, label });
    }
    return links;
  }
  async function resolvePassportLink(raw, serverName) {
    if (!isStr(raw)) return null;
    const target = raw.trim();
    if (!/^https?:\/\//i.test(target)) return null;
    if (!/(action=passport|cardh?\.php)/i.test(target)) return null;
    try {
      const r = await fetch(target, { redirect: "follow", signal: AbortSignal.timeout(10000) });
      if (!r.ok) return null;
      const txt = await r.text();
      const links = passportLinks(txt, target);
      const wanted = String(serverName || "").trim().replace(/地狱之门/g, "").replace(/(服务器|区服|区)$/g, "").replace(/[\s【】\[\]]/g, "");
      const link = wanted
        ? links.find((x) => x.label.replace(/地狱之门/g, "").replace(/(服务器|区服|区)$/g, "").replace(/[\s【】\[\]]/g, "").includes(wanted))
        : links[0];
      if (!link) return wanted ? false : null;
      let gameLink = link.href;
      if (/action=login_game/i.test(gameLink)) {
        const login = await fetch(gameLink, { redirect: "follow", signal: AbortSignal.timeout(10000) });
        if (!login.ok) return null;
        const redirect = /top\.location\.href\s*=\s*['"]([^'"]+)/i.exec(await login.text());
        if (!redirect) return null;
        gameLink = redirect[1].replace(/&amp;/g, "&");
      }
      return parseAccountUrl(gameLink);
    } catch (e) {
      return null;
    }
  }
  async function getPassportServers(raw) {
    if (!isStr(raw) || !/^https?:\/\//i.test(raw.trim()) || !/(action=passport|cardh?\.php)/i.test(raw)) return [];
    try {
      const r = await fetch(raw.trim(), { redirect: "follow", signal: AbortSignal.timeout(10000) });
      if (!r.ok) return [];
      return passportLinks(await r.text(), raw.trim()).map((x) => ({ name: x.label.replace(/^地狱之门[【\[]?/, "").replace(/[】\]]$/, "") }));
    } catch (e) {
      return [];
    }
  }
  function serName(ser) {
    const e = serverCfg && serverCfg[ser];
    return e && e.name ? String(e.name) : "";
  }
  function normServer(s) {
    return String(s || "").replace(/地狱之门/g, "").replace(/(服务器|区服|区)$/g, "").replace(/[\s【】\[\]]/g, "").toLowerCase();
  }
  /* 接受区服名(如 天秤区)、区服代号(如 ser21)或界面显示格式(天秤区 (ser21)) */
  function resolveSerInput(raw) {
    const text = String(raw || "").trim();
    if (!text) return "";
    const shown = /^(.*?)\s*[（(]\s*(ser\d+)\s*[）)]\s*$/i.exec(text);
    if (shown) return shown[2].toLowerCase();
    if (/^ser\d+$/i.test(text)) return text.toLowerCase();
    if (serverCfg && Object.prototype.hasOwnProperty.call(serverCfg, text)) return text;
    const want = normServer(text);
    if (!want || !serverCfg) return "";
    for (const [ser, info] of Object.entries(serverCfg)) {
      if (normServer(info && info.name) === want) return ser;
    }
    return "";
  }
  function validateAccountInput(body) {
    if (!isStr(body.label) || !body.label.trim()) return "label required";
    /* uid/pwd/ser 全部可选：链接里没有也能加账号，进窗口手动登录一次即可 */
    if (isStr(body.ser) && body.ser.trim() && !serValid(body.ser)) return "unknown ser";
    return null;
  }
  function validateUidUnique(uid, exceptId) {
    return !accounts.some((a) => a.uid === uid && a.id !== exceptId);
  }

  /* ---------- 路由 ---------- */
  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (e) {
      send(res, 500, { error: e.message });
    }
  });

  async function route(req, res) {
    const u = new URL(req.url, "http://" + HOST);
    const p = u.pathname;
    const method = req.method;

    if (p === "/dashboard.html" || p === "/") {
      const html = await fsp.readFile(dashboardPath);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "frame-ancestors 'none'",
        "content-length": html.length
      });
      res.end(html);
      return;
    }
    if (p === "/bot/dungeons.js" && method === "GET") {
      const js = await fsp.readFile(path.join(__dirname, "bot", "dungeons.js"));
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(js);
      return;
    }
    if (!p.startsWith("/api/")) return send(res, 404, { error: "not found" });
    if (!isLocalApiRequest(req)) return send(res, 403, { error: "foreign origin" });

    const acctHeader = req.headers["x-account"] || null;

    /* --- 机器人接口（X-Account） --- */
    if (p === "/api/config" && method === "GET") {
      const a = acctHeader && accountById(acctHeader);
      if (!a) return send(res, 404, { error: "unknown account" });
      return send(res, 200, { effective: effectiveConfig(a), version: versionOf(a.id) });
    }
    if (p === "/api/state" && (method === "GET" || method === "POST")) {
      const body = method === "POST" ? await readBody(req) : null;
      const a = acctHeader && accountById(acctHeader);
      if (!a) return send(res, 404, { error: "unknown account" });
      if (method === "POST") {
        if (!isObj(body)) return send(res, 400, { error: "object body required" });
        states.set(a.id, body);
        mergePickups(a.id, body);
        lastSeen.set(a.id, Date.now());
        return send(res, 200, { ok: true });
      }
      if (method === "GET") {
        const st = states.get(a.id) || null;
        return send(res, 200, st || {});
      }
    }
    if (p === "/api/log" && method === "POST") {
      const body = await readBody(req);
      const a = acctHeader && accountById(acctHeader);
      if (!a) return send(res, 404, { error: "unknown account" });
      const items = Array.isArray(body) ? body : [body];
      for (const it of items) {
        if (!isObj(it)) continue;
        logLine(a.id, it.level, it.msg);
      }
      lastSeen.set(a.id, Date.now());
      return send(res, 200, { ok: true });
    }
    if (p === "/api/control" && method === "GET") {
      const a = acctHeader && accountById(acctHeader);
      if (!a) return send(res, 404, { error: "unknown account" });
      const c = controlOf(a.id);
      const out = { version: versionOf(a.id), run: c.run, reloadPage: c.reloadPage, resumeVersion: c.resumeVersion };
      c.reloadPage = false; // 消费一次
      return send(res, 200, out);
    }
    if (p === "/api/self/control" && method === "POST") {
      const body = await readBody(req);
      const a = acctHeader && accountById(acctHeader);
      if (!a) return send(res, 404, { error: "unknown account" });
      const action = body && body.action;
      if (action === "pause" || action === "resume") {
        const c = setRun(a.id, action === "resume");
        logLine(a.id, "info", action === "pause" ? "页面内暂停挂机" : "页面内恢复挂机");
        return send(res, 200, { ok: true, run: c.run, resumeVersion: c.resumeVersion });
      }
      if (action === "focus") {
        const c = controlOf(a.id);
        await runController("focus", a.id);
        return send(res, 200, { ok: true, resumeVersion: c.resumeVersion });
      }
      return send(res, 400, { error: "action must be pause|resume|focus" });
    }
    if (p === "/api/self/dungeon-finished" && method === "POST") {
      const a = acctHeader && accountById(acctHeader);
      if (!a) return send(res, 404, { error: "unknown account" });
      const overrides = deepMerge(a.overrides || {}, { farm: { dungeon: { enabled: false }, fight: false, routeMode: "stay" } });
      const next = { ...a, overrides };
      saveAccount(next);
      logLine(a.id, "info", "副本完成，已切换为页面挂机查看模式");
      return send(res, 200, { effective: effectiveConfig(next), overrides, version: versionOf(a.id) });
    }
    if (p === "/api/dungeon/learned" && method === "PUT") {
      const body = await readBody(req);
      const a = acctHeader && accountById(acctHeader);
      if (!a) return send(res, 404, { error: "unknown account" });
      if (!isObj(body) || !Object.entries(body).every(([dungeon, rooms]) =>
        isStr(dungeon) && !["__proto__", "constructor", "prototype"].includes(dungeon) &&
        isObj(rooms) && Object.entries(rooms).every(([step, room]) => /^(0|[1-9]\d*)$/.test(step) && isStr(room)))) {
        return send(res, 400, { error: "invalid learned rooms" });
      }
      const farm = isObj(a.overrides.farm) ? a.overrides.farm : {};
      const dungeon = isObj(farm.dungeon) ? farm.dungeon : {};
      const overrides = { ...a.overrides, farm: { ...farm, dungeon: { ...dungeon, learned: body } } };
      saveAccount({ ...a, overrides });
      return send(res, 200, { ok: true });
    }

    /* --- 仪表盘接口 --- */
    if (p === "/api/accounts" && method === "GET") {
      return send(res, 200, accounts.map(accountView));
    }
    if (p === "/api/servers" && method === "GET") {
      if (!serverCfg) await loadServerCfg();
      const list = Object.entries(serverCfg || {})
        .map(([ser, info]) => ({ ser, name: String((info && info.name) || ser) }))
        .sort((a, b) => {
          const na = parseInt(a.ser.replace(/\D/g, ""), 10) || 0;
          const nb = parseInt(b.ser.replace(/\D/g, ""), 10) || 0;
          return na - nb || a.ser.localeCompare(b.ser);
        });
      return send(res, 200, list);
    }
    if (p === "/api/passport-servers" && method === "POST") {
      const body = await readBody(req);
      return send(res, 200, await getPassportServers(body && body.url));
    }
    if (p === "/api/accounts" && method === "POST") {
      const body = await readBody(req);
      if (!isObj(body)) return send(res, 400, { error: "object body required" });
      const existing = body.id ? accountById(body.id) : null;
      if (body.id && !existing) return send(res, 404, { error: "unknown account" });
      /* 修改现有账号:保留凭据等未提交字段,只更新传入项 */
      if (existing) {
        const next = { ...existing };
        if (body.label !== undefined) {
          if (!isStr(body.label)) return send(res, 400, { error: "label required" });
          next.label = body.label.trim();
        }
        if (body.url !== undefined) {
          const url = String(body.url || "").trim();
          if (url) next.url = url;
          else delete next.url;
        }
        if (body.serverName !== undefined || body.ser !== undefined) {
          if (!serverCfg) await loadServerCfg();
          const rawServer = isStr(body.ser) ? body.ser : body.serverName;
          let ser = resolveSerInput(rawServer);
          if (!ser && isStr(body.serverName) && isStr(next.url) && /(action=passport|cardh?\.php)/i.test(next.url)) {
            const pass = await resolvePassportLink(next.url, body.serverName);
            if (pass && pass.ser) ser = canonSer(pass.ser);
          }
          if (!ser) return send(res, 400, { error: "unknown server" });
          next.ser = ser;
        }
        if (body.uid !== undefined) {
          if (!isStr(body.uid)) return send(res, 400, { error: "uid required" });
          const uid = body.uid.trim();
          if (uid && !validateUidUnique(uid, next.id)) return send(res, 400, { error: "duplicate uid" });
          next.uid = uid;
        }
        if (body.pwd !== undefined) next.pwd = String(body.pwd);
        if (typeof body.headless === "boolean") next.headless = body.headless;
        if (typeof body.enabled === "boolean") next.enabled = body.enabled;
        if (isStr(body.profileId) && profileById(body.profileId)) next.profileId = body.profileId;
        saveAccount(next);
        logLine(next.id, "info", "更新账号 " + next.label);
        notify();
        return send(res, 200, accountView(next));
      }
      if (!serverCfg) await loadServerCfg();
      /* 只给链接时，从链接里拆出 uid/pwd/ser/label */
      if (isStr(body.url)) {
        const u = parseAccountUrl(body.url);
        if (!body.label && u.label) body.label = u.label;
        /* 通行证链接：页面里的真实 uid 优先于链接里的 name */
        const pass = !body.uid || !body.pwd ? await resolvePassportLink(body.url, isStr(body.serverName) ? body.serverName : serName(body.ser)) : null;
        if (pass === false) return send(res, 400, { error: "server not found in passport page" });
        const useUid = pass ? pass.uid : u.uid;
        const usePwd = pass ? pass.pwd : u.pwd;
        const useSer = pass ? pass.ser : u.ser;
        if (!body.uid && useUid) body.uid = useUid;
        if (!body.pwd && usePwd) body.pwd = usePwd;
        if (pass && pass.ser) body.ser = canonSer(pass.ser);
        else if (!body.ser && useSer) body.ser = resolveSerInput(useSer) || canonSer(useSer);
      }
      if (!body.ser && isStr(body.serverName)) {
        const ser = resolveSerInput(body.serverName);
        if (!ser) return send(res, 400, { error: "unknown server" });
        body.ser = ser;
      }
      if (body.ser) body.ser = canonSer(body.ser);
      if (!body.ser) body.ser = "ser21"; /* 没写服务器时给默认区，游戏才肯开门 */
      if (!body.label) body.label = serName(body.ser) || (body.uid ? "账号 " + String(body.uid).slice(-4) : "账号");
      const err = validateAccountInput(body);
      if (err) return send(res, 400, { error: err });
      if (isStr(body.uid) && body.uid.trim() && !validateUidUnique(body.uid, null)) {
        return send(res, 400, { error: "duplicate uid" });
      }
      const rec = {
        id: newId("acc_"),
        overrides: offAccountOverrides(),
        enabled: false,
        headless: true,
        profileId: "default"
      };
      rec.label = body.label.trim();
      rec.uid = isStr(body.uid) ? body.uid.trim() : "";
      rec.pwd = isStr(body.pwd) ? body.pwd : "";
      rec.ser = isStr(body.ser) ? body.ser.trim() : "";
      if (isStr(body.url) && body.url.trim()) rec.url = body.url.trim();
      if (typeof body.headless === "boolean") rec.headless = body.headless;
      if (typeof body.enabled === "boolean") rec.enabled = body.enabled;
      if (isStr(body.profileId) && profileById(body.profileId)) rec.profileId = body.profileId;
      saveAccount(rec);
      logLine(rec.id, "info", "新增账号 " + rec.label);
      notify();
      return send(res, 200, accountView(rec));
    }
    let m = /^\/api\/accounts\/([^/]+)$/.exec(p);
    if (m) {
      const a = accountById(decodeURIComponent(m[1]));
      if (!a) return send(res, 404, { error: "unknown account" });
      if (method === "GET") {
        return send(res, 200, { ...a, serverName: serName(a.ser) || a.ser || "", status: statusOf(a.id), state: states.get(a.id) || null });
      }
      if (method === "DELETE") {
        persist(accountDocument(accounts.filter((x) => x.id !== a.id), selectedId === a.id ? null : selectedId));
        await runController("stop", a.id);
        states.delete(a.id);
        status.delete(a.id);
        versions.delete(a.id);
        controls.delete(a.id);
        logBuf.delete(a.id);
        lastSeen.delete(a.id);
        visibles.delete(a.id);
        logLine("system", "info", "删除账号 " + a.label);
        notify();
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: "method not allowed" });
    }

    m = /^\/api\/accounts\/([^/]+)\/config$/.exec(p);
    if (m) {
      const body = method === "PUT" ? await readBody(req) : null;
      const a = accountById(decodeURIComponent(m[1]));
      if (!a) return send(res, 404, { error: "unknown account" });
      if (method === "GET") {
        return send(res, 200, { effective: effectiveConfig(a), overrides: a.overrides, version: versionOf(a.id) });
      }
      if (method === "PUT") {
        if (!isObj(body)) return send(res, 400, { error: "object body required" });
        const allowed = ["farm", "rules", "settings"];
        const keys = Object.keys(body);
        if (!keys.length) return send(res, 400, { error: "empty body" });
        for (const k of keys) {
          if (!allowed.includes(k)) return send(res, 400, { error: "unknown key: " + k });
          if (k === "rules" && !Array.isArray(body[k])) return send(res, 400, { error: "rules must be array" });
          if (k !== "rules" && !isObj(body[k])) return send(res, 400, { error: k + " must be object" });
        }
        const overrides = deepMerge(a.overrides || {}, body);
        /* 房间记录是机器人整份上报的，按整体替换（深合并会留下已失效的旧房间名） */
        if (body.farm && body.farm.dungeon && body.farm.dungeon.learned) {
          overrides.farm.dungeon.learned = body.farm.dungeon.learned;
        }
        const next = { ...a, overrides };
        saveAccount(next);
        logLine(a.id, "info", "更新挂机配置: " + keys.join(","));
        return send(res, 200, { effective: effectiveConfig(next), overrides });
      }
      return send(res, 405, { error: "method not allowed" });
    }

    m = /^\/api\/accounts\/([^/]+)\/apply-profile$/.exec(p);
    if (m && method === "POST") {
      const body = await readBody(req);
      const a = accountById(decodeURIComponent(m[1]));
      if (!a) return send(res, 404, { error: "unknown account" });
      const pid = body && body.profileId;
      if (!isStr(pid) || !profileById(pid)) return send(res, 404, { error: "unknown profile" });
      const next = { ...a, profileId: pid, overrides: {} };
      saveAccount(next);
      logLine(a.id, "info", "应用方案 " + profileById(pid).name);
      return send(res, 200, { effective: effectiveConfig(next), overrides: next.overrides });
    }

    m = /^\/api\/accounts\/([^/]+)\/snapshot$/.exec(p);
    if (m && method === "POST") {
      const body = await readBody(req);
      const a = accountById(decodeURIComponent(m[1]));
      if (!a) return send(res, 404, { error: "unknown account" });
      if (!isObj(body) || !isStr(body.name)) return send(res, 400, { error: "name required" });
      const eff = completeConfig(a);
      const prof = {
        id: newId("prof_"),
        name: body.name.trim(),
        description: isStr(body.description) ? body.description : "",
        farm: clone(eff.farm),
        rules: clone(eff.rules),
        settings: clone(eff.settings),
        updatedAt: Date.now()
      };
      persist(profileDocument([...profiles, prof]));
      logLine(a.id, "info", "保存方案 " + prof.name);
      return send(res, 200, prof);
    }

    const controlActions = ["start", "stop", "restart", "pause", "resume", "show", "hide", "focus"];
    m = /^\/api\/accounts\/([^/]+)\/control$/.exec(p);
    if (m && method === "POST") {
      const body = await readBody(req);
      const a = accountById(decodeURIComponent(m[1]));
      if (!a) return send(res, 404, { error: "unknown account" });
      const action = body && body.action;
      if (!controlActions.includes(action)) return send(res, 400, { error: "bad action" });
      if (action === "start" || action === "restart") {
        /* 通行证链接里的 uid 是会话级的：每次启动前重新取一次 */
        const pass = isStr(a.url) ? await resolvePassportLink(a.url, serName(a.ser) || "") : null;
        if (accountById(a.id) !== a) return send(res, 409, { error: "account changed" });
        const next = { ...a, enabled: true };
        if (pass && pass.uid) {
          next.uid = pass.uid;
          if (pass.pwd) next.pwd = pass.pwd;
          if (pass.ser) next.ser = pass.ser;
        }
        saveAccount(next, !!(pass && pass.uid));
        void runController(action, a.id);
      } else if (action === "stop") {
        saveAccount({ ...a, enabled: false }, false);
        await runController("stop", a.id);
      } else if (action === "pause") {
        setRun(a.id, false);
        logLine(a.id, "info", "暂停挂机");
      } else if (action === "resume") {
        setRun(a.id, true);
        logLine(a.id, "info", "恢复挂机");
      } else {
        await runController(action, a.id);
      }
      const current = accountById(a.id);
      return send(res, 200, { ok: true, account: current && accountView(current) });
    }

    if (p === "/api/profiles" && method === "GET") {
      return send(res, 200, profiles.map((x) => ({
        id: x.id, name: x.name, description: x.description || "", updatedAt: x.updatedAt || null
      })));
    }
    if (p === "/api/profiles" && method === "POST") {
      const body = await readBody(req);
      if (!isObj(body) || !isStr(body.name)) return send(res, 400, { error: "name required" });
      const base = isStr(body.fromProfileId) ? profileById(body.fromProfileId) : null;
      const src = base
        ? { farm: base.farm, rules: base.rules, settings: base.settings }
        : { farm: clone(defaults.farm || {}), rules: clone(defaults.rules || []), settings: clone(defaults.settings || {}) };
      const prof = {
        id: newId("prof_"),
        name: body.name.trim(),
        description: isStr(body.description) ? body.description : "",
        farm: clone((body.farm && isObj(body.farm) ? body.farm : src.farm) || {}),
        rules: clone(Array.isArray(body.rules) ? body.rules : src.rules || []),
        settings: clone((body.settings && isObj(body.settings) ? body.settings : src.settings) || {}),
        updatedAt: Date.now()
      };
      persist(profileDocument([...profiles, prof]));
      return send(res, 200, prof);
    }
    m = /^\/api\/profiles\/([^/]+)$/.exec(p);
    if (m) {
      const body = method === "PUT" ? await readBody(req) : null;
      const prof = profileById(decodeURIComponent(m[1]));
      if (!prof) return send(res, 404, { error: "unknown profile" });
      if (method === "GET") return send(res, 200, prof);
      if (method === "PUT") {
        const next = { ...prof };
        if (!isObj(body)) return send(res, 400, { error: "object body required" });
        if (body.name !== undefined) {
          if (!isStr(body.name)) return send(res, 400, { error: "name required" });
          next.name = body.name.trim();
        }
        if (body.description !== undefined) next.description = String(body.description);
        if (body.farm !== undefined) {
          if (!isObj(body.farm)) return send(res, 400, { error: "farm must be object" });
          next.farm = clone(body.farm);
        }
        if (body.rules !== undefined) {
          if (!Array.isArray(body.rules)) return send(res, 400, { error: "rules must be array" });
          next.rules = clone(body.rules);
        }
        if (body.settings !== undefined) {
          if (!isObj(body.settings)) return send(res, 400, { error: "settings must be object" });
          next.settings = clone(body.settings);
        }
        next.updatedAt = Date.now();
        persist(profileDocument(profiles.map((x) => x === prof ? next : x)));
        for (const a of accounts) if (a.profileId === prof.id) bump(a.id);
        return send(res, 200, next);
      }
      if (method === "DELETE") {
        if (prof.id === "default") return send(res, 404, { error: "default profile is protected" });
        const remaining = profileDocument(profiles.filter((x) => x !== prof));
        const changed = accounts.filter((a) => a.profileId === prof.id);
        if (changed.length) {
          const next = accounts.map((a) => a.profileId === prof.id ? { ...a, profileId: "default" } : a);
          persist(accountDocument(next, selectedId, changed), remaining);
        } else {
          persist(remaining);
        }
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: "method not allowed" });
    }

    if (p === "/api/export" && method === "GET") {
      const a = accountById(u.searchParams.get("acct") || "");
      if (!a) return send(res, 404, { error: "unknown account" });
      const full = completeConfig(a);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "content-disposition": 'attachment; filename="' + a.id + ".json\""
      });
      res.end(JSON.stringify(full, null, 2));
      return;
    }
    if (p === "/api/import" && method === "POST") {
      const body = await readBody(req);
      if (!isObj(body) || !body.json) return send(res, 400, { error: "acct+json required" });
      const a = accountById(String(body.acct || ""));
      if (!a) return send(res, 404, { error: "unknown account" });
      let payload = body.json;
      if (typeof payload === "string") {
        try {
          payload = JSON.parse(payload);
        } catch {
          return send(res, 400, { error: "invalid json" });
        }
      }
      if (!isObj(payload)) return send(res, 400, { error: "json must be object" });
      const allowed = ["farm", "rules", "settings"];
      for (const k of Object.keys(payload)) {
        if (!allowed.includes(k)) return send(res, 400, { error: "unknown key: " + k });
      }
      if (payload.rules !== undefined && !Array.isArray(payload.rules)) {
        return send(res, 400, { error: "rules must be array" });
      }
      const overrides = deepMerge(a.overrides || {}, payload);
      const next = { ...a, overrides };
      saveAccount(next);
      logLine(a.id, "info", "导入配置");
      return send(res, 200, { effective: effectiveConfig(next), overrides });
    }

    if (p === "/api/log" && method === "GET") {
      const acct = u.searchParams.get("acct") || "";
      const since = Number(u.searchParams.get("since") || 0) || 0;
      const arr = logBuf.get(acct) || [];
      const entries = arr.filter((e) => e.seq > since);
      return send(res, 200, { entries, next: seq });
    }

    return send(res, 404, { error: "not found" });
  }

  async function runController(action, id) {
    const fn = controller[action];
    if (typeof fn !== "function") return;
    try {
      await fn(id);
    } catch (e) {
      logLine(id, "error", action + " 失败: " + e.message);
    }
  }

  const initial = [];
  if (accountsDirty) initial.push(accountDocument(accounts));
  if (profilesDirty) initial.push(profileDocument(profiles));
  if (initial.length) persist(...initial);

  return new Promise((resolve) => {
    server.listen(0, HOST, () => {
      const port = server.address().port;
      const url = "http://" + HOST + ":" + port;
      loadServerCfg().catch(() => {});
      resolve({
        url,
        port,
        accounts: () => accounts.map((a) => ({ ...a })),
        /* 软件启动时：所有账号一律置为停止，必须手动点「启动」才运行 */
        stopAllOnStartup() {
          const any = accounts.some((a) => a.enabled);
          if (!any) return;
          const next = accounts.map((a) => (a.enabled ? { ...a, enabled: false } : a));
          persist(accountDocument(next, selectedId));
          logLine("system", "info", "启动时已将所有账号设为停止状态，请手动点击启动");
        },
        accountById,
        profiles: () => profiles.map((p) => ({ ...p })),
        effectiveConfig,
        setStatus(id, s) {
          if (!accountById(id)) return;
          status.set(id, s);
          if (s === "stopped") {
            states.delete(id);
            picked.delete(id);
            visibles.set(id, false);
          }
        },
        setVisible(id, v) {
          visibles.set(id, !!v);
        },
        isVisible(id) {
          return !!visibles.get(id);
        },
        getStatus: statusOf,
        setState(id, st) {
          states.set(id, st);
          lastSeen.set(id, Date.now());
        },
        log: logLine,
        versionOf,
        bump,
        notify,
        setController(c) {
          controller = c || {};
        },
        controller: () => controller,
        close() {
          return new Promise((r) => {
            server.close(() => r());
            setTimeout(() => r(), 1500);
          });
        }
      });
    });
  });
}

module.exports = { startHub, deepMerge, isLocalApiRequest };
