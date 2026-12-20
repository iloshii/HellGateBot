"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { startHub } = require("../hub");
const { startMirror } = require("../mirror");

const localFetch = globalThis.fetch;

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dybot-hub-test-"));
  t.after(() => fs.rmSync(dataDir, { force: true, recursive: true }));
  t.mock.method(globalThis, "fetch", async () => ({ ok: false }));

  const accountsFile = path.join(dataDir, "accounts.json");
  const profilesFile = path.join(dataDir, "profiles.json");
  const alpha = {
    id: "alpha", label: "测试甲", enabled: true, headless: true, profileId: "training",
    overrides: { farm: { dungeon: { id: "mishi", startStep: 2, learned: { mishi: { 1: "旧房间" } } } } }
  };
  const beta = { id: "beta", label: "测试乙", enabled: false, headless: true, profileId: "default", overrides: {} };
  const training = { id: "training", name: "训练方案", farm: { training: true }, rules: [], settings: {} };
  const accounts = { accounts: [alpha, beta], selectedId: alpha.id };
  const profiles = { profiles: [{ id: "default", name: "默认方案", farm: {}, rules: [], settings: {} }, training] };
  fs.writeFileSync(accountsFile, JSON.stringify(accounts));
  fs.writeFileSync(profilesFile, JSON.stringify(profiles));
  return { dataDir, accountsFile, profilesFile, alpha, beta, training };
}

function api({ url }, pathname, { method = "GET", body, headers = {} } = {}) {
  const init = { method, headers };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { ...headers, "content-type": "application/json" };
  }
  return localFetch(url + pathname, init).then(async (res) => ({ status: res.status, body: await res.json() }));
}

function diskJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("account edit updates label/url/server and preserves stored credentials", async (t) => {
  const { dataDir } = fixture(t);
  fs.writeFileSync(path.join(dataDir, "serverCfg.json"), JSON.stringify({
    ser2: { name: "永恒区" },
    ser21: { name: "天秤区" }
  }));
  const hub = await startHub({ dataDir });
  t.after(() => hub.close());
  const servers = await api(hub, "/api/servers");
  assert.equal(servers.status, 200);
  assert.deepEqual(servers.body, [{ ser: "ser2", name: "永恒区" }, { ser: "ser21", name: "天秤区" }]);
  const created = await api(hub, "/api/accounts", {
    method: "POST",
    body: { url: "http://dy.dygame.net/h5/?uid=U9&pwd=P9&ser=ser2", label: "旧备注" }
  });
  assert.equal(created.status, 200);
  const id = created.body.id;
  const edited = await api(hub, "/api/accounts", {
    method: "POST",
    body: { id, label: "新备注", url: "http://example.test/login", serverName: "天秤区" }
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.label, "新备注");
  assert.equal(edited.body.ser, "ser21");
  const detail = await api(hub, "/api/accounts/" + id);
  assert.equal(detail.body.label, "新备注");
  assert.equal(detail.body.serverName, "天秤区");
  assert.equal(detail.body.url, "http://example.test/login");
  assert.equal(detail.body.uid, "U9");
  assert.equal(detail.body.pwd, "P9");
  const added = await api(hub, "/api/accounts", { method: "POST", body: { ser: "ser2" } });
  assert.equal(added.status, 200);
  assert.equal(added.body.ser, "ser2");
  assert.equal(added.body.label, "永恒区");
  const bad = await api(hub, "/api/accounts", { method: "POST", body: { id, label: "x", serverName: "不存在区" } });
  assert.equal(bad.status, 400);
});

test("desktop export includes complete effective farm settings, defaults, and all rules", async (t) => {
  const { dataDir, alpha } = fixture(t);
  const hub = await startHub({ dataDir });
  t.after(() => hub.close());
  const rules = [
    { enabled: true, priority: 5, cooldownMs: 1000, when: { has: ["属性"] }, then: [{ click: "时薪" }] },
    { enabled: false, priority: 20, cooldownMs: 1000, when: { regex: { time: "时薪" } }, then: [{ wait: 900 }] }
  ];
  const put = await api(hub, "/api/accounts/alpha/config", {
    method: "PUT",
    body: { rules, farm: { skills: { auto: true, default: "霜冻之星", map: [{ monster: "牛头人", skill: "冰雹术" }] }, dungeon: { enabled: true, id: "mishi", repeat: true, repeatCount: 3, keywords: { mishi: { pickup: ["祈", "双"], skip: ["药"] } } } } }
  });
  assert.equal(put.status, 200);
  const exp = await api(hub, "/api/export?acct=alpha");
  assert.equal(exp.status, 200);
  assert.deepEqual(exp.body.rules, rules);
  assert.deepEqual(exp.body.farm.dungeon.keywords, { mishi: { pickup: ["祈", "双"], skip: ["药"] } });
  assert.deepEqual(exp.body.farm.dungeon.learned, { mishi: { 1: "旧房间" } });
  assert.equal(exp.body.farm.dungeon.id, "mishi");
  assert.equal(exp.body.farm.dungeon.repeat, true);
  assert.equal(exp.body.farm.dungeon.repeatCount, 3);
  assert.equal(exp.body.farm.skills.auto, true);
  assert.deepEqual(exp.body.farm.skills.map, [{ monster: "牛头人", skill: "冰雹术" }]);
  assert.equal(exp.body.farm.enabled, true);
  assert.equal(exp.body.farm.pickup, true);
  assert.equal(exp.body.farm.pickupBooks, true);
  assert.equal(exp.body.farm.potions.hp.pct, 35);
  assert.equal(exp.body.settings.loopTickMs, 800);
  const snap = await api(hub, "/api/accounts/alpha/snapshot", { method: "POST", body: { name: "新方案", description: "备注" } });
  assert.equal(snap.status, 200);
  assert.equal(snap.body.name, "新方案");
  assert.equal(snap.body.description, "备注");
  assert.deepEqual(snap.body.rules, rules);
  assert.equal(snap.body.farm.dungeon.repeat, true);
  assert.equal(snap.body.farm.dungeon.repeatCount, 3);
  assert.deepEqual(snap.body.farm.dungeon.keywords, { mishi: { pickup: ["祈", "双"], skip: ["药"] } });
  assert.equal(snap.body.farm.enabled, true);
  assert.equal(snap.body.settings.loopTickMs, 800);
});

test("a failed desktop save leaves the running and stored configuration consistent", async (t) => {
  const { dataDir, accountsFile, profilesFile, alpha, training } = fixture(t);
  const stop = t.mock.fn();
  const hub = await startHub({ dataDir, controller: { stop } });
  t.after(() => hub.close());
  const account = "/api/accounts/alpha";
  const config = account + "/config";
  const profile = "/api/profiles/training";
  const originalAccounts = fs.readFileSync(accountsFile);
  const originalProfiles = fs.readFileSync(profilesFile);
  const originalConfig = (await api(hub, config)).body;
  const rename = fs.renameSync;
  let failFile = accountsFile;
  t.mock.method(fs, "renameSync", (source, target) => {
    if (target === failFile && source.endsWith(".tmp")) {
      throw Object.assign(new Error("synthetic save failure"), { code: "EACCES" });
    }
    return rename(source, target);
  });

  const [failed, invalid] = await Promise.all([
    api(hub, config, { method: "PUT", body: { farm: { rejected: true } } }),
    api(hub, profile, { method: "PUT", body: { name: "丢弃此更名", farm: [] } })
  ]);
  assert.equal(failed.status, 500);
  assert.equal(invalid.status, 400);
  assert.equal((await api(hub, account + "/control", { method: "POST", body: { action: "stop" } })).status, 500);
  assert.equal((await api(hub, account, { method: "DELETE" })).status, 500);
  assert.equal(stop.mock.callCount(), 0);
  assert.equal((await api(hub, account)).body.enabled, true);
  assert.deepEqual((await api(hub, config)).body, originalConfig);
  assert.deepEqual((await api(hub, profile)).body, training);
  assert.deepEqual(fs.readFileSync(accountsFile), originalAccounts);
  assert.deepEqual(fs.readFileSync(profilesFile), originalProfiles);

  failFile = profilesFile;
  assert.equal((await api(hub, profile, { method: "DELETE" })).status, 500);
  assert.equal((await api(hub, account)).body.profileId, alpha.profileId);
  assert.deepEqual((await api(hub, config)).body, originalConfig);
  assert.deepEqual((await api(hub, profile)).body, training);
  assert.deepEqual(fs.readFileSync(accountsFile), originalAccounts);
  assert.deepEqual(fs.readFileSync(profilesFile), originalProfiles);

  failFile = null;
  const [first, second] = await Promise.all([
    api(hub, config, { method: "PUT", body: { farm: { retained: true } } }),
    api(hub, config, { method: "PUT", body: { settings: { retained: true } } })
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal((await api(hub, profile, { method: "DELETE" })).status, 200);
  const stored = diskJson(accountsFile).accounts[0];
  assert.equal(stored.profileId, "default");
  assert.equal(stored.overrides.farm.retained, true);
  assert.equal(stored.overrides.settings.retained, true);
  assert.deepEqual((await api(hub, config)).body.overrides, stored.overrides);
  assert.deepEqual(diskJson(profilesFile).profiles.map(({ id }) => id), ["default"]);
});

test("desktop startup preserves malformed stores and surfaces I/O failures", async (t) => {
  const { dataDir, accountsFile, profilesFile } = fixture(t);
  const brokenAccounts = Buffer.from('{"accounts": [' + "\r\n");
  const brokenProfiles = Buffer.from('{"profiles": [null]}');
  fs.writeFileSync(accountsFile, brokenAccounts);
  fs.writeFileSync(profilesFile, brokenProfiles);

  const read = fs.readFileSync;
  const error = Object.assign(new Error("synthetic read failure"), { code: "EACCES" });
  const rename = fs.renameSync;
  const denySave = t.mock.method(fs, "renameSync", (source, target) => {
    if (target === profilesFile) throw error;
    return rename(source, target);
  });
  assert.throws(() => startHub({ dataDir }), /storage write failed/);
  denySave.mock.restore();
  assert.deepEqual(fs.readFileSync(accountsFile), brokenAccounts);
  assert.deepEqual(fs.readFileSync(profilesFile), brokenProfiles);
  const deny = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === profilesFile) throw error;
    return read(file, ...args);
  });
  assert.throws(() => startHub({ dataDir }), error);
  deny.mock.restore();
  assert.deepEqual(fs.readFileSync(accountsFile), brokenAccounts);
  assert.deepEqual(fs.readFileSync(profilesFile), brokenProfiles);

  const hub = await startHub({ dataDir });
  t.after(() => hub.close());
  for (const [file, original] of [[accountsFile, brokenAccounts], [profilesFile, brokenProfiles]]) {
    const prefix = path.basename(file) + ".corrupt-";
    const copies = fs.readdirSync(dataDir).filter((name) => name.startsWith(prefix));
    assert.ok(copies.length > 0);
    for (const copy of copies) assert.deepEqual(fs.readFileSync(path.join(dataDir, copy)), original);
  }
  assert.equal((await api(hub, "/api/accounts")).status, 200);
  assert.equal((await api(hub, "/api/profiles")).body[0].id, "default");
});

test("账号区服不限于 serverCfg：支持手动 ser、表外代号与通行证页面区服", async (t) => {
  const { dataDir } = fixture(t);
  fs.writeFileSync(path.join(dataDir, "serverCfg.json"), JSON.stringify({
    ser2: { name: "永恒区" },
    ser21: { name: "天秤区" }
  }));
  const hub = await startHub({ dataDir });
  t.after(() => hub.close());

  const added = await api(hub, "/api/accounts", { method: "POST", body: { ser: "SER99" } });
  assert.equal(added.status, 200);
  assert.equal(added.body.ser, "ser99");
  const badName = await api(hub, "/api/accounts", { method: "POST", body: { serverName: "不存在区" } });
  assert.equal(badName.status, 400);
  const edited = await api(hub, "/api/accounts", { method: "POST", body: { id: added.body.id, serverName: "ser98" } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.ser, "ser98");

  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("cardh.php")) {
      return { ok: true, text: async () => '<a href="/h5/index.html?_uid=U7&_pwd=P7&_ser=ser30">地狱之门【新服】</a>' };
    }
    return { ok: false };
  };
  t.after(() => { globalThis.fetch = prevFetch; });

  const passportUrl = "http://dy.dygame.net/cardh.php?name=u&pwd=p";
  const passportServers = await api(hub, "/api/passport-servers", { method: "POST", body: { url: passportUrl } });
  assert.deepEqual(passportServers.body, [{ name: "新服" }]);
  const passport = await api(hub, "/api/accounts", { method: "POST", body: { url: passportUrl, serverName: "新服" } });
  assert.equal(passport.status, 200);
  assert.equal(passport.body.ser, "ser30");
  const moved = await api(hub, "/api/accounts", { method: "POST", body: { id: passport.body.id, serverName: "新服" } });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.ser, "ser30");
});

test("新账号默认配置所有勾选项都关闭，且不改变默认方案", async (t) => {
  const { dataDir, profilesFile } = fixture(t);
  fs.rmSync(profilesFile, { force: true });
  fs.writeFileSync(path.join(dataDir, "serverCfg.json"), JSON.stringify({ ser21: { name: "天秤区" } }));
  const hub = await startHub({ dataDir });
  t.after(() => hub.close());
  const created = await api(hub, "/api/accounts", { method: "POST", body: { ser: "ser21" } });
  assert.equal(created.status, 200);
  const cfg = await api(hub, "/api/accounts/" + created.body.id + "/config");
  const farm = cfg.body.effective.farm;
  for (const k of ["enabled", "fight", "skipElite", "pickup", "pickupBooks", "pickupGems"]) {
    assert.equal(farm[k], false, k);
  }
  assert.equal(farm.potions.hp.enabled, false);
  assert.equal(farm.potions.mp.enabled, false);
  assert.deepEqual(farm.route, []);
  assert.equal(farm.routeMode, "stay");
  assert.ok(cfg.body.effective.rules.length > 0);
  assert.ok(cfg.body.effective.rules.every((r) => r.enabled === false));
  const fullDefault = await api(hub, "/api/profiles/default");
  assert.equal(fullDefault.status, 200);
  assert.equal(fullDefault.body.farm.enabled, true);
  assert.ok(fullDefault.body.rules.some((r) => r.enabled === true));
});

test("首次启动不创建占位空账号", async (t) => {
  const { dataDir, accountsFile } = fixture(t);
  fs.rmSync(accountsFile, { force: true });
  const hub = await startHub({ dataDir });
  t.after(() => hub.close());
  const accounts = await api(hub, "/api/accounts");
  assert.deepEqual(accounts.body, []);
  assert.deepEqual(diskJson(accountsFile).accounts, []);
});

test("desktop mirror isolates accounts and serves only the bot API", async (t) => {
  const { dataDir, accountsFile, alpha, beta } = fixture(t);
  const hub = await startHub({ dataDir });
  t.after(() => hub.close());
  const mirror = await startMirror({ account: alpha, hubUrl: hub.url, cacheDir: path.join(dataDir, "cache") });
  t.after(() => mirror.close());

  const fromMirror = { "x-account": beta.id, origin: mirror.url, "sec-fetch-site": "same-origin" };
  const config = await api(mirror, "/api/config", { headers: fromMirror });
  assert.equal(config.status, 200);
  assert.equal(config.body.effective.farm.training, true);
  for (const pathname of ["/api", "/api/accounts", "/api/accounts/beta", "/api/profiles", "/api/state", "/api/log"]) {
    assert.equal((await api(mirror, pathname, { headers: fromMirror })).status, 403);
  }
  assert.equal((await api(mirror, "/api/accounts/alpha/config", { method: "PUT", body: {}, headers: fromMirror })).status, 403);
  assert.equal((await api(mirror, "/api/config", { method: "POST", body: {}, headers: fromMirror })).status, 403);
  assert.equal((await api(hub, "/api/accounts", { headers: { origin: mirror.url } })).status, 403);
  assert.equal((await api(hub, "/api/accounts", { headers: { "sec-fetch-site": "same-site" } })).status, 403);
  assert.equal((await api(mirror, "/api/config", { headers: { origin: hub.url } })).status, 403);

  const state = { room: "测试房间" };
  assert.equal((await api(mirror, "/api/state", { method: "POST", body: state, headers: fromMirror })).status, 200);
  assert.deepEqual((await api(hub, "/api/state", { headers: { "x-account": alpha.id } })).body, state);
  assert.deepEqual((await api(hub, "/api/state", { headers: { "x-account": beta.id } })).body, {});
  assert.equal((await api(mirror, "/api/log", { method: "POST", body: [{ msg: "测试日志" }], headers: fromMirror })).status, 200);

  const learned = "/api/dungeon/learned";
  assert.equal((await api(mirror, learned, { method: "PUT", body: { mishi: { "-1": "无效房间" } }, headers: fromMirror })).status, 400);
  const rooms = { mishi: { 0: "新房间" } };
  assert.equal((await api(mirror, learned, { method: "PUT", body: rooms, headers: fromMirror })).status, 200);
  const stored = diskJson(accountsFile).accounts;
  assert.deepEqual(stored[0].overrides.farm.dungeon, { id: "mishi", startStep: 2, learned: rooms });
  assert.deepEqual(stored[1].overrides, {});

  const control = (server, headers) => api(server, "/api/control", { headers }).then((value) => value.body);
  const self = (action) => api(mirror, "/api/self/control", { method: "POST", body: { action }, headers: fromMirror });
  const dash = (action) => api(hub, "/api/accounts/alpha/control", { method: "POST", body: { action } });
  const initial = await control(mirror, fromMirror);
  assert.equal(initial.resumeVersion, 0);
  assert.equal((await dash("pause")).status, 200);
  assert.equal((await control(mirror, fromMirror)).run, false);
  assert.deepEqual((await self("resume")).body, { ok: true, run: true, resumeVersion: 1 });
  assert.equal((await dash("resume")).status, 200);
  assert.deepEqual((await self("pause")).body, { ok: true, run: false, resumeVersion: 2 });
  assert.deepEqual((await self("resume")).body, { ok: true, run: true, resumeVersion: 3 });
  assert.deepEqual(await control(mirror, fromMirror), { ...initial, run: true, resumeVersion: 3 });
  assert.deepEqual(await control(mirror, fromMirror), { ...initial, run: true, resumeVersion: 3 });
  assert.equal((await control(hub, { "x-account": beta.id })).resumeVersion, 0);
});

test("desktop start control returns before a slow game window finishes loading", async (t) => {
  const { dataDir, alpha } = fixture(t);
  let resolveStart;
  const start = () => new Promise((resolve) => { resolveStart = resolve; });
  const hub = await startHub({ dataDir, controller: { start } });
  t.after(() => hub.close());
  const result = await Promise.race([
    api(hub, "/api/accounts/alpha/control", { method: "POST", body: { action: "start" } }),
    new Promise((resolve) => setTimeout(() => resolve(null), 100))
  ]);
  assert.ok(result, "启动接口不能等待游戏页面加载完成");
  assert.equal(result.status, 200);
  assert.equal((await api(hub, "/api/accounts/alpha")).body.enabled, true);
  resolveStart();
});

test("desktop stopped account clears its pickup snapshot", async (t) => {
  const { dataDir, alpha } = fixture(t);
  const hub = await startHub({ dataDir });
  t.after(() => hub.close());
  const headers = { "x-account": alpha.id };
  await api(hub, "/api/state", {
    method: "POST",
    headers,
    body: { room: "测试房间", pickups: [{ t: 1, name: "测试掉落" }], pickupCounts: { "测试掉落": 1 } }
  });
  assert.ok((await api(hub, "/api/accounts")).body.find((a) => a.id === alpha.id).state.pickups.length);
  hub.setStatus(alpha.id, "stopped");
  const view = (await api(hub, "/api/accounts")).body.find((a) => a.id === alpha.id);
  assert.equal(view.state, null);
});
