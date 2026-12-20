/* 安卓版 hub：仪表盘页内运行，数据存 localStorage，控制动作转给原生层。
   与桌面 hub.js 保持同一套数据形状与接口语义。 */
(function () {
  "use strict";

  var NATIVE = window.DyBotNative || null;
  var K_ACC = "dybot.accounts";
  var K_PRO = "dybot.profiles";

  var accounts = [];
  var profiles = [];
  var selectedId = null;
  var states = {};   /* id -> {state,lastSeen,status} */
  var picked = {};   /* id -> { counts, log } 跨页面重启累计 */
  var K_PICK = "dybot.picked";
  var logs = {};     /* id -> [{seq,t,level,msg}] */
  var logSeq = 0;
  var versions = {};
  var defaultFarm = null;
  var defaultRules = null;
  var defaultSettings = null;

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function num(v, d) { var n = Number(v); return isFinite(n) ? n : d; }
  function isStr(v) { return typeof v === "string" && v.trim().length > 0; }
  function isObj(v) { return v && typeof v === "object" && !Array.isArray(v); }
  function newId(p) { return p + Math.random().toString(36).slice(2, 10); }

  function loadSaved(key, valid) {
    var raw = localStorage.getItem(key);
    if (raw === null) return null;
    var value;
    try { value = JSON.parse(raw); } catch (e) { throw new Error("本地存档损坏: " + key); }
    if (!valid(value)) throw new Error("本地存档格式错误: " + key);
    return value;
  }

  function records(value) {
    return Array.isArray(value) && value.every(function (item) { return isObj(item) && isStr(item.id); });
  }

  function load() {
    var a = loadSaved(K_ACC, function (data) { return isObj(data) && records(data.accounts); });
    var p = loadSaved(K_PRO, function (data) { return isObj(data) && records(data.profiles); });
    var k = loadSaved(K_PICK, function (data) {
      return isObj(data) && Object.keys(data).every(function (id) {
        var item = data[id];
        return isObj(item) && isObj(item.counts) && Array.isArray(item.log) && item.log.every(isObj);
      });
    });
    if (a) { accounts = a.accounts; selectedId = a.selectedId || null; }
    if (p) profiles = p.profiles;
    if (k) picked = k;
    return !!a;
  }
  function saveAcc(next) { localStorage.setItem(K_ACC, JSON.stringify({ accounts: next || accounts, selectedId: selectedId })); }
  function updateAccount(a, patch) {
    var replacement = Object.assign({}, a, patch);
    var next = accounts.map(function (candidate) { return candidate === a ? replacement : candidate; });
    saveAcc(next);
    accounts = next;
  }

  function mergePickups(id, st) {
    if (!st || !Array.isArray(st.pickups) || !st.pickups.length) return;
    var cur = picked[id] || { counts: {}, log: [] };
    var seen = Object.create(null);
    cur.log.forEach(function (x) { seen[String(x.t) + "|" + x.name] = 1; });
    var added = false;
    st.pickups.forEach(function (x) {
      if (!x || !x.name || !isFinite(x.t)) return;
      var key = String(x.t) + "|" + x.name;
      if (seen[key]) return;
      seen[key] = 1;
      if (!added) cur = { counts: Object.assign(Object.create(null), cur.counts), log: cur.log.slice() };
      cur.log.push({ t: x.t, name: x.name });
      cur.counts[x.name] = (cur.counts[x.name] || 0) + 1;
      added = true;
    });
    if (!added) return;
    if (cur.log.length > 500) cur.log.splice(0, cur.log.length - 500);
    var next = Object.assign(Object.create(null), picked);
    next[id] = cur;
    localStorage.setItem(K_PICK, JSON.stringify(next));
    picked = next;
  }
  function savePro() { localStorage.setItem(K_PRO, JSON.stringify({ profiles: profiles })); }

  function ensureDefaults() {
    if (!profiles.length) {
      profiles = [{
        id: "default", name: "默认方案", description: "内置",
        farm: clone(defaultFarm || {}), rules: clone(defaultRules || []),
        settings: clone(defaultSettings || {}), updatedAt: Date.now()
      }];
      savePro();
    }
  }

  function profileOf(id) {
    for (var i = 0; i < profiles.length; i++) if (profiles[i].id === id) return profiles[i];
    return profiles[0] || null;
  }
  /* 新账号默认所有勾选项都不勾选：挂机/战斗/拾取/药品/规则全部关闭 */
  function offAccountOverrides() {
    var p = profileOf("default") || {};
    var srcRules = Array.isArray(p.rules) ? p.rules : (defaultRules || []);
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
      rules: (Array.isArray(srcRules) ? srcRules : []).map(function (r) {
        return isObj(r) ? Object.assign({}, clone(r), { enabled: false }) : r;
      })
    };
  }
  function accountById(id) {
    for (var i = 0; i < accounts.length; i++) if (accounts[i].id === id) return accounts[i];
    return null;
  }
  function merge(base, patch) {
    var out = Object.assign({}, base);
    Object.keys(patch || {}).forEach(function (k) {
      var v = patch[k];
      out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : clone(v);
    });
    return out;
  }
  function effective(a) {
    var p = profileOf(a.profileId) || {};
    var base = { farm: p.farm || {}, rules: p.rules || [], settings: p.settings || {} };
    return merge(base, a.overrides || {});
  }
  function completeConfig(a) {
    var eff = effective(a);
    return {
      farm: merge(clone(defaultFarm || {}), eff.farm || {}),
      rules: Array.isArray(eff.rules) ? eff.rules : clone(defaultRules || []),
      settings: merge(clone(defaultSettings || {}), eff.settings || {})
    };
  }
  function verOf(id) { return versions[id] || 1; }
  function bump(id) { versions[id] = verOf(id) + 1; }
  function bumpProfile(pid) {
    accounts.forEach(function (a) { if (a.profileId === pid) bump(a.id); });
  }

  function resumeOf(a) { return Number.isSafeInteger(a.resumeVersion) && a.resumeVersion >= 0 ? a.resumeVersion : 0; }
  function setRun(a, run) {
    var resumeVersion = resumeOf(a) + (run ? 1 : 0);
    if (run || a.run !== false) updateAccount(a, { run: run, resumeVersion: resumeVersion });
    return { ok: true, run: run, resumeVersion: resumeVersion };
  }

  function status(id) {
    var s = states[id];
    return s && s.status ? s.status : "stopped";
  }
  function view(a) {
    var s = states[a.id] || {};
    var stBase = s.state || null;
    var agg = picked[a.id];
    var stView = stBase
      ? Object.assign({}, stBase, agg ? { pickups: agg.log.slice(-100), pickupCounts: agg.counts } : {})
      : (agg ? { pickups: agg.log.slice(-100), pickupCounts: agg.counts } : null);
    return {
      id: a.id, label: a.label, ser: a.ser, serverName: serName(a.ser) || a.ser || "", enabled: !!a.enabled, headless: !!a.headless,
      profileId: a.profileId, status: status(a.id), state: stView,
      lastSeen: s.lastSeen || null, visible: !!s.visible
    };
  }

  function pushLog(id, level, msg) {
    if (!logs[id]) logs[id] = [];
    var arr = logs[id];
    arr.push({ seq: ++logSeq, t: Date.now(), level: level || "info", msg: String(msg) });
    if (arr.length > 500) arr.splice(0, arr.length - 500);
  }

  function native(fn, arg) {
    if (!NATIVE || typeof NATIVE[fn] !== "function") return null;
    try { return NATIVE[fn](arg); } catch (e) { return null; }
  }

  /* ---------------- 链接解析（与桌面一致） ---------------- */
  function parseUrl(raw) {
    var out = {};
    if (!isStr(raw)) return out;
    var u;
    try { u = new URL(raw.trim(), "http://dy.dygame.net"); } catch (e) { return out; }
    function pick(keys) {
      for (var i = 0; i < keys.length; i++) {
        var v = u.searchParams.get(keys[i]);
        if (v && v.trim()) return v.trim();
      }
      return "";
    }
    out.uid = pick(["uid", "_uid", "u", "user", "account", "name", "nick", "userid", "user_id"]);
    out.pwd = pick(["pwd", "_pwd", "p", "pass", "password", "pw"]);
    out.ser = pick(["ser", "_ser", "s", "server", "zone"]);
    out.label = pick(["label", "_label", "nick", "name"]);
    return out;
  }
  function serName(ser) {
    var raw = native("serverCfg");
    if (!raw) return "";
    try {
      var cfg = JSON.parse(raw);
      return cfg && cfg[ser] && cfg[ser].name ? String(cfg[ser].name) : "";
    } catch (e) { return ""; }
  }
  function canonSer(v) {
    var s = isStr(v) ? String(v).trim() : "";
    return /^ser\d+$/i.test(s) ? s.toLowerCase() : s;
  }
  function serValid(ser) {
    if (!isStr(ser)) return false;
    var s = canonSer(ser);
    if (/^ser\d+$/i.test(s)) return true;
    var raw = native("serverCfg");
    if (!raw) return true;
    try { return Object.prototype.hasOwnProperty.call(JSON.parse(raw), s); } catch (e) { return true; }
  }
  function normServer(s) {
    return String(s || "").replace(/地狱之门/g, "").replace(/(服务器|区服|区)$/g, "").replace(/[\s【】\[\]]/g, "").toLowerCase();
  }
  function resolveSerInput(raw) {
    var text = String(raw || "").trim();
    if (!text) return "";
    var shown = /^(.*?)\s*[（(]\s*(ser\d+)\s*[）)]\s*$/i.exec(text);
    if (shown) return shown[2].toLowerCase();
    if (/^ser\d+$/i.test(text)) return text.toLowerCase();
    var cfgRaw = native("serverCfg");
    if (!cfgRaw) return "";
    var cfg;
    try { cfg = JSON.parse(cfgRaw); } catch (e) { return ""; }
    if (Object.prototype.hasOwnProperty.call(cfg, text)) return text;
    var want = normServer(text);
    if (!want) return "";
    for (var k in cfg) {
      if (Object.prototype.hasOwnProperty.call(cfg, k) && normServer(cfg[k] && cfg[k].name) === want) return k;
    }
    return "";
  }
  /* ---------------- 路由 ---------------- */
  function route(method, path, body, acct) {
    var m;
    var u = new URL(path, "http://hub.local");
    var p = u.pathname;
    var q = u.searchParams;

    /* 机器人：账号来自身份 */
    if (p === "/api/config" && method === "GET") {
      var a = accountById(acct);
      if (!a) return err(404, "unknown account");
      return ok({ effective: effective(a), version: verOf(a.id) });
    }
    if (p === "/api/state") {
      var a2 = accountById(acct);
      if (!a2) return err(404, "unknown account");
      if (method === "POST") {
        mergePickups(acct, body);
        states[acct] = states[acct] || {};
        states[acct].state = body || {};
        states[acct].lastSeen = Date.now();
        return ok(true);
      }
      return ok((states[acct] || {}).state || null);
    }
    if (p === "/api/log" && method === "POST") {
      var list = Array.isArray(body) ? body : [body];
      list.forEach(function (x) { if (x) pushLog(acct, x.level, x.msg); });
      return ok(true);
    }
    if (p === "/api/control" && method === "GET") {
      var a3 = accountById(acct);
      if (!a3) return err(404, "unknown account");
      var st = states[acct] || {};
      var reloadPage = !!st.reloadPage;
      st.reloadPage = false;
      return ok({ version: verOf(a3.id), run: a3.run !== false, resumeVersion: resumeOf(a3), reloadPage: reloadPage });
    }
    if (p === "/api/self/control" && method === "POST") {
      var a4 = accountById(acct);
      if (!a4) return err(404, "unknown account");
      var act = body && body.action;
      if (act === "pause" || act === "resume") return ok(setRun(a4, act === "resume"));
      if (act === "focus") { native("hideAll"); return ok({ ok: true, resumeVersion: resumeOf(a4) }); }
      return err(400, "bad action");
    }
    if (p === "/api/self/dungeon-finished" && method === "POST") {
      var doneAcct = accountById(acct);
      if (!doneAcct) return err(404, "unknown account");
      doneAcct.overrides = merge(doneAcct.overrides || {}, { farm: { dungeon: { enabled: false }, fight: false, routeMode: "stay" } });
      saveAcc();
      bump(doneAcct.id);
      return ok({ effective: effective(doneAcct), overrides: doneAcct.overrides, version: verOf(doneAcct.id) });
    }

    /* 仪表盘 */
    if (p === "/api/accounts" && method === "GET") return ok(accounts.map(view));
    if (p === "/api/servers" && method === "GET") {
      var serverList = [];
      try {
        var srvCfg = JSON.parse(native("serverCfg") || "{}");
        Object.keys(srvCfg).forEach(function (k) {
          serverList.push({ ser: k, name: String((srvCfg[k] && srvCfg[k].name) || k) });
        });
      } catch (e) {}
      serverList.sort(function (a, b) {
        var na = parseInt(String(a.ser).replace(/\D/g, ""), 10) || 0;
        var nb = parseInt(String(b.ser).replace(/\D/g, ""), 10) || 0;
        return na - nb || String(a.ser).localeCompare(String(b.ser));
      });
      return ok(serverList);
    }
    if (p === "/api/passport-servers" && method === "POST") {
      var passportServersRaw = native("passportServers", body && body.url);
      try { return ok(passportServersRaw ? JSON.parse(passportServersRaw) : []); }
      catch (e) { return ok([]); }
    }
    if (p === "/api/accounts" && method === "POST") {
      if (!isObj(body)) return err(400, "object body required");
      var ex = body.id ? accountById(body.id) : null;
      if (body.id && !ex) return err(404, "unknown account");
      if (ex) {
        var nextAcc = Object.assign({}, ex);
        if (body.label !== undefined) {
          if (!isStr(body.label)) return err(400, "label required");
          nextAcc.label = String(body.label).trim();
        }
        if (body.url !== undefined) {
          var nextUrl = isStr(body.url) ? String(body.url).trim() : "";
          if (nextUrl) nextAcc.url = nextUrl;
          else delete nextAcc.url;
        }
        if (body.serverName !== undefined || body.ser !== undefined) {
          var rawServer = isStr(body.ser) ? body.ser : body.serverName;
          var nextSer = resolveSerInput(rawServer);
          var passportUrl = isStr(body.url) ? String(body.url).trim() : (isStr(nextAcc.url) ? nextAcc.url : "");
          if (!nextSer && isStr(body.serverName) && /(action=passport|cardh?\.php)/i.test(passportUrl)) {
            var resRaw = native("resolvePassport", JSON.stringify({ url: passportUrl, serverName: body.serverName }));
            try {
              var resObj = resRaw ? JSON.parse(resRaw) : null;
              if (resObj && resObj.ser) nextSer = canonSer(resObj.ser);
            } catch (e) {}
          }
          if (!nextSer) return err(400, "unknown server");
          nextAcc.ser = nextSer;
        }
        if (body.uid !== undefined) {
          if (!isStr(body.uid)) return err(400, "uid required");
          var uid0 = String(body.uid).trim();
          if (uid0 && accounts.some(function (a) { return a.uid === uid0 && a.id !== nextAcc.id; })) return err(400, "duplicate uid");
          nextAcc.uid = uid0;
        }
        if (body.pwd !== undefined) nextAcc.pwd = String(body.pwd);
        if (body.headless !== undefined) nextAcc.headless = !!body.headless;
        if (body.profileId !== undefined && profileOf(body.profileId) && profileOf(body.profileId).id === body.profileId) nextAcc.profileId = body.profileId;
        updateAccount(ex, nextAcc);
        bump(nextAcc.id);
        return ok(view(accountById(nextAcc.id)));
      }
      /* uid/pwd/ser 全部可选：链接里没有也能加账号，进窗口手动登录一次即可 */
      if (isStr(body.url)) {
        var pu = parseUrl(body.url);
        if (!body.label && pu.label) body.label = pu.label;
        if (!body.uid && pu.uid) body.uid = pu.uid;
        if (!body.pwd && pu.pwd) body.pwd = pu.pwd;
        if (!body.ser && pu.ser) body.ser = resolveSerInput(pu.ser) || canonSer(pu.ser);
      }
      if (isStr(body.url) && /(action=passport|cardh?\.php)/i.test(body.url)) {
        var resolvedRaw = native("resolvePassport", JSON.stringify({ url: body.url, serverName: body.serverName || "" }));
        try {
          var resolved = resolvedRaw ? JSON.parse(resolvedRaw) : null;
          if (resolved) { body.uid = resolved.uid; body.pwd = resolved.pwd; body.ser = canonSer(resolved.ser); }
          else if (body.serverName) return err(400, "server not found in passport page");
        } catch (e) {}
      }
      if (!body.ser && isStr(body.serverName)) {
        var serByNm = resolveSerInput(body.serverName);
        if (!serByNm) return err(400, "unknown server");
        body.ser = serByNm;
      }
      if (body.ser) body.ser = canonSer(body.ser);
      if (!body.ser) body.ser = "ser21";
      if (!body.label) body.label = serName(body.ser) || (body.uid ? "账号 " + String(body.uid).slice(-4) : "账号");
      if (!isStr(body.label)) return err(400, "label required");
      var bodySer = isStr(body.ser) ? String(body.ser).trim() : "";
      if (bodySer && !serValid(bodySer)) return err(400, "unknown ser");
      var bodyUid = isStr(body.uid) ? String(body.uid).trim() : "";
      if (bodyUid) {
        var dup = accounts.some(function (a) { return a.uid === bodyUid; });
        if (dup) return err(400, "duplicate uid");
      }
      var rec = {
        id: newId("acc_"), overrides: offAccountOverrides(), enabled: false, headless: true, profileId: "default", run: true
      };
      rec.label = String(body.label).trim();
      rec.uid = bodyUid;
      rec.pwd = isStr(body.pwd) ? String(body.pwd) : "";
      rec.ser = bodySer || "ser21";
      if (isStr(body.serverName)) rec.serverName = String(body.serverName).trim();
      if (isStr(body.url)) rec.url = String(body.url).trim();
      if (body.headless !== undefined) rec.headless = !!body.headless;
      accounts.push(rec);
      saveAcc();
      bump(rec.id);
      return ok(view(rec));
    }
    m = /^\/api\/accounts\/([^/]+)$/.exec(p);
    if (m) {
      var a5 = accountById(decodeURIComponent(m[1]));
      if (!a5) return err(404, "unknown account");
      if (method === "GET") {
        var full5 = clone(a5);
        full5.serverName = serName(a5.ser) || a5.ser || "";
        return ok(full5);
      }
      if (method === "DELETE") {
        var remaining = accounts.filter(function (x) { return x.id !== a5.id; });
        saveAcc(remaining);
        accounts = remaining;
        delete states[a5.id];
        delete logs[a5.id];
        native("stopGame", a5.id);
        return ok(true);
      }
      return err(405, "method not allowed");
    }
    m = /^\/api\/accounts\/([^/]+)\/config$/.exec(p);
    if (m) {
      var a6 = accountById(decodeURIComponent(m[1]));
      if (!a6) return err(404, "unknown account");
      if (method === "GET") return ok({ effective: effective(a6), overrides: a6.overrides || {}, version: verOf(a6.id) });
      if (method === "PUT") {
        if (!isObj(body)) return err(400, "object body required");
        var allowed = ["farm", "rules", "settings"];
        var keys = Object.keys(body);
        for (var i = 0; i < keys.length; i++) if (allowed.indexOf(keys[i]) < 0) return err(400, "unknown key: " + keys[i]);
        a6.overrides = a6.overrides || {};
        keys.forEach(function (k) {
          /* 仪表盘只提交改动的字段，这里按层合并，别把已存的覆盖冲掉 */
          a6.overrides[k] = k === "rules" ? body[k] : merge(a6.overrides[k] || {}, body[k]);
        });
        if (body.farm && body.farm.dungeon && body.farm.dungeon.learned) {
          a6.overrides.farm = a6.overrides.farm || {};
          a6.overrides.farm.dungeon = a6.overrides.farm.dungeon || {};
          a6.overrides.farm.dungeon.learned = body.farm.dungeon.learned;
        }
        saveAcc();
        bump(a6.id);
        return ok({ effective: effective(a6), overrides: a6.overrides, version: verOf(a6.id) });
      }
      return err(405, "method not allowed");
    }
    m = /^\/api\/accounts\/([^/]+)\/apply-profile$/.exec(p);
    if (m && method === "POST") {
      var a7 = accountById(decodeURIComponent(m[1]));
      if (!a7) return err(404, "unknown account");
      var pid = body && body.profileId;
      if (!profileOf(pid) || profileOf(pid).id !== pid) return err(404, "unknown profile");
      a7.profileId = pid;
      a7.overrides = {};
      saveAcc();
      bump(a7.id);
      return ok({ effective: effective(a7), overrides: {}, version: verOf(a7.id) });
    }
    m = /^\/api\/accounts\/([^/]+)\/snapshot$/.exec(p);
    if (m && method === "POST") {
      var a8 = accountById(decodeURIComponent(m[1]));
      if (!a8) return err(404, "unknown account");
      if (!body || !isStr(body.name)) return err(400, "name required");
      var eff = completeConfig(a8);
      var prof = {
        id: newId("prof_"), name: String(body.name).trim(),
        description: body.description || "", farm: eff.farm, rules: eff.rules,
        settings: eff.settings, updatedAt: Date.now()
      };
      profiles.push(prof);
      savePro();
      return ok(prof);
    }
    m = /^\/api\/accounts\/([^/]+)\/control$/.exec(p);
    if (m && method === "POST") {
      var a9 = accountById(decodeURIComponent(m[1]));
      if (!a9) return err(404, "unknown account");
      var action = body && body.action;
      if (action === "pause" || action === "resume") { setRun(a9, action === "resume"); return ok(true); }
      if (action === "start") {
        updateAccount(a9, { enabled: true });
        states[a9.id] = states[a9.id] || {};
        states[a9.id].status = "starting";
        native("startGame", JSON.stringify({ id: a9.id, label: a9.label, uid: a9.uid, pwd: a9.pwd, ser: a9.ser, url: a9.url, serverName: a9.serverName }));
        return ok(true);
      }
      if (action === "stop") {
        updateAccount(a9, { enabled: false });
        states[a9.id] = states[a9.id] || {};
        states[a9.id].status = "stopped";
        native("stopGame", a9.id);
        return ok(true);
      }
      if (action === "restart") {
        updateAccount(a9, { enabled: true });
        native("stopGame", a9.id);
        states[a9.id] = states[a9.id] || {};
        states[a9.id].status = "starting";
        native("startGame", JSON.stringify({ id: a9.id, label: a9.label, uid: a9.uid, pwd: a9.pwd, ser: a9.ser, url: a9.url, serverName: a9.serverName }));
        return ok(true);
      }
      if (action === "show") { native("showGame", a9.id); return ok(true); }
      if (action === "hide") { native("hideAll"); return ok(true); }
      if (action === "focus") { native("hideAll"); return ok(true); }
      return err(400, "bad action");
    }

    if (p === "/api/profiles" && method === "GET") return ok(profiles.map(function (p2) {
      return { id: p2.id, name: p2.name, description: p2.description, updatedAt: p2.updatedAt };
    }));
    if (p === "/api/profiles" && method === "POST") {
      if (!body || !isStr(body.name)) return err(400, "name required");
      var np = {
        id: newId("prof_"), name: String(body.name).trim(), description: body.description || "",
        farm: body.farm || clone(defaultFarm || {}), rules: body.rules || clone(defaultRules || []),
        settings: body.settings || clone(defaultSettings || {}), updatedAt: Date.now()
      };
      profiles.push(np);
      savePro();
      return ok(np);
    }
    m = /^\/api\/profiles\/([^/]+)$/.exec(p);
    if (m) {
      var pp = profileOf(decodeURIComponent(m[1]));
      if (!pp || pp.id !== decodeURIComponent(m[1])) return err(404, "unknown profile");
      if (method === "GET") return ok(clone(pp));
      if (method === "PUT") {
        if (!isObj(body)) return err(400, "object body required");
        if (body.name !== undefined) pp.name = String(body.name).trim() || pp.name;
        if (body.description !== undefined) pp.description = body.description;
        ["farm", "rules", "settings"].forEach(function (k) { if (body[k] !== undefined) pp[k] = body[k]; });
        pp.updatedAt = Date.now();
        savePro();
        bumpProfile(pp.id);
        return ok(clone(pp));
      }
      if (method === "DELETE") {
        if (pp.id === "default") return err(404, "default profile is protected");
        profiles = profiles.filter(function (x) { return x.id !== pp.id; });
        accounts.forEach(function (a) { if (a.profileId === pp.id) { a.profileId = "default"; bump(a.id); } });
        savePro();
        saveAcc();
        return ok(true);
      }
      return err(405, "method not allowed");
    }

    if (p === "/api/log" && method === "GET") {
      var who = q.get("acct");
      var since = num(q.get("since"), 0);
      var arr = (logs[who] || []).filter(function (x) { return x.seq > since; });
      var last = arr.length ? arr[arr.length - 1].seq : since;
      return ok({ entries: arr.slice(-200), next: last });
    }
    if (p === "/api/export" && method === "GET") {
      var ae = accountById(q.get("acct"));
      if (!ae) return err(404, "unknown account");
      return ok(completeConfig(ae));
    }
    if (p === "/api/import" && method === "POST") {
      var ai = body && accountById(body.acct);
      if (!ai || !isObj(body.json)) return err(400, "bad import");
      var allowed2 = ["farm", "rules", "settings"];
      var kk = Object.keys(body.json).filter(function (k) { return allowed2.indexOf(k) >= 0; });
      if (!kk.length) return err(400, "no farm/rules/settings");
      ai.overrides = ai.overrides || {};
      kk.forEach(function (k) { ai.overrides[k] = body.json[k]; });
      saveAcc();
      bump(ai.id);
      return ok({ effective: effective(ai), overrides: ai.overrides, version: verOf(ai.id) });
    }
    return err(404, "not found");
  }

  function ok(body) { return { status: 200, body: body }; }
  function err(status, msg) { return { status: status, body: { error: msg } }; }

  function validLearned(learned) {
    return isObj(learned) && Object.keys(learned).every(function (id) {
      var steps = learned[id];
      return isStr(id) && ["__proto__", "constructor", "prototype"].indexOf(id) < 0 &&
        isObj(steps) && Object.keys(steps).every(function (step) {
          return /^(0|[1-9][0-9]*)$/.test(step) && isStr(steps[step]);
        });
    });
  }

  function gameRoute(method, path, body, acct) {
    var a = accountById(acct);
    if (!a) return err(404, "unknown account");
    switch (method + " " + path) {
      case "GET /api/config":
      case "GET /api/control":
      case "GET /api/state":
      case "POST /api/state":
      case "POST /api/log":
      case "POST /api/self/control":
      case "POST /api/self/dungeon-finished":
        return route(method, path, body, acct);
      case "PUT /api/dungeon/learned":
        if (!validLearned(body)) return err(400, "invalid learned rooms");
        var overrides = a.overrides || {};
        var farm = isObj(overrides.farm) ? overrides.farm : {};
        var dungeon = Object.assign({}, isObj(farm.dungeon) ? farm.dungeon : {}, { learned: body });
        updateAccount(a, { overrides: Object.assign({}, overrides, { farm: Object.assign({}, farm, { dungeon: dungeon }) }) });
        bump(a.id);
        return ok({ ok: true });
      default:
        return err(403, "game route forbidden");
    }
  }

  /* ---------------- 对外的三个入口 ---------------- */

  /* 仪表盘页自己调用（同步转 Promise） */
  window.__hubApi = function (path, opts) {
    opts = opts || {};
    return ready.then(function () {
      var r = route(String(opts.method || "GET").toUpperCase(), path, opts.body === undefined ? null : opts.body, null);
      return r.status >= 400
        ? Promise.reject(new Error((r.body && r.body.error) || ("HTTP " + r.status)))
        : r.body;
    });
  };

  /* 游戏页通过原生桥转发进来 */
  window.__hubRpc = function (m) {
    return ready.then(function () {
      var body = m.body ? JSON.parse(m.body) : null;
      return gameRoute(m.method, m.path, body, m.acct);
    }).then(function (r) {
      if (NATIVE && NATIVE.hubReply) NATIVE.hubReply(m.id, r.status < 400 ? "true" : "false", JSON.stringify(r.body));
    }, function (e) {
      if (NATIVE && NATIVE.hubReply) NATIVE.hubReply(m.id, "false", JSON.stringify({ error: String(e && e.message || e) }));
    });
  };

  window.__hubStatus = function (acct, status) {
    if (!acct) return;
    states[acct] = states[acct] || {};
    states[acct].status = status;
    if (status === "running") states[acct].lastSeen = Date.now();
  };
  window.__hubLog = function (acct, level, msg) {
    if (!acct) return;
    pushLog(acct, level, msg);
  };

  /* 后台悬浮框 / 前台服务通知使用的状态快照（每 1 秒由原生层读取） */
  function overlayStatusText(status, paused) {
    if (status === "running") return paused ? "已暂停" : "运行中";
    if (status === "starting") return "启动中";
    if (status === "error") return "异常";
    if (status === "stopped") return "已停止";
    return status || "已停止";
  }
  function overlaySummary() {
    var rows = accounts.map(function (a) {
      var rec = states[a.id] || {};
      var st = rec.state || {};
      var b = st.battle || {};
      var stats = st.stats || {};
      var stStatus = status(a.id);
      var paused = a.run === false || (stStatus === "running" && st.run === false);
      var hasBattleHp = b.selfHp !== null && b.selfHp !== undefined && isFinite(b.selfHp);
      var hp = hasBattleHp ? b.selfHp : (stats.hp !== null && stats.hp !== undefined && isFinite(stats.hp) ? stats.hp : null);
      var hpMax = hasBattleHp && b.selfMaxHp ? b.selfMaxHp : stats.hpMax;
      var hasBattleMp = b.selfMp !== null && b.selfMp !== undefined && isFinite(b.selfMp);
      var mp = hasBattleMp ? b.selfMp : (stats.mp !== null && stats.mp !== undefined && isFinite(stats.mp) ? stats.mp : null);
      var mpMax = hasBattleMp && b.selfMaxMp ? b.selfMaxMp : stats.mpMax;
      var pick = picked[a.id];
      var pickupTotal = 0;
      if (pick && pick.counts) {
        Object.keys(pick.counts).forEach(function (k) { pickupTotal += num(pick.counts[k], 0); });
      }
      var lg = logs[a.id];
      var lastLog = lg && lg.length ? lg[lg.length - 1] : null;
      var lastLogMessage = lastLog ? String(lastLog.msg || "") : "";
      return {
        id: a.id,
        label: a.label || a.id || "账号",
        server: a.serverName || a.ser || "",
        status: stStatus,
        paused: paused,
        statusText: overlayStatusText(stStatus, paused),
        room: st.room || "",
        enemy: b.enemyName || "",
        modal: st.modal || "",
        hp: hp,
        hpMax: hpMax,
        mp: mp,
        mpMax: mpMax,
        pickups: pickupTotal,
        log: lastLog ? { t: num(lastLog.t, 0), level: String(lastLog.level || "info"), msg: lastLogMessage } : null
      };
    });
    var running = 0, paused = 0, starting = 0, stopped = 0, error = 0;
    rows.forEach(function (r) {
      if (r.status === "running") {
        if (r.paused) paused++; else running++;
      } else if (r.status === "starting") starting++;
      else if (r.status === "error") error++;
      else stopped++;
    });
    return {
      total: rows.length, running: running, paused: paused, starting: starting,
      stopped: stopped, error: error, accounts: rows
    };
  }
  window.__hubOverlayData = function () {
    try { return JSON.stringify(overlaySummary()); } catch (e) { return ""; }
  };

  /* ---------------- 启动 ---------------- */
  var ready;
  function boot(hasAccounts) {
    return fetch("rules.default.json")
      .then(function (r) { return r.json(); })
      .then(function (d) {
        defaultFarm = d.farm || {};
        defaultRules = d.rules || [];
        defaultSettings = d.settings || {};
      })
      .catch(function () { })
      .then(function () {
        ensureDefaults();
        if (!accounts.length) {
          selectedId = null;
          if (!hasAccounts) saveAcc();
        }
      });
  }
  ready = Promise.resolve().then(load).then(boot);
  window.__hubReady = ready;
})();
