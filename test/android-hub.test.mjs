import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

/* Android 版 hub 跑在仪表盘 WebView 里，这里用最小 shim 在 Node 里验证接口语义 */
function makeHub(native, store = new Map(), setItem = (key, value) => store.set(key, String(value)), seedAccounts = true) {
  if (seedAccounts && !store.has("dybot.accounts") && !store.has("dybot.profiles") && !store.has("dybot.picked")) {
    store.set("dybot.accounts", JSON.stringify({ accounts: [{
      id: "acc1", label: "测试账号", uid: "", pwd: "", ser: "ser21",
      enabled: false, headless: true, profileId: "default", overrides: {}, run: true
    }], selectedId: "acc1" }));
  }
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem,
    removeItem: (k) => store.delete(k)
  };
  const defaults = fs.readFileSync("rules.default.json", "utf8");
  const fetchShim = async () => ({ json: async () => JSON.parse(defaults) });
  const win = { DyBotNative: native };
  const src = fs.readFileSync("android/assets/hub.js", "utf8");
  new Function("window", "localStorage", "fetch", src)(win, localStorage, fetchShim);
  return win;
}

function makeGameHub(store, setItem) {
  let seq = 0;
  const replies = new Map();
  let focused = 0;
  const w = makeHub({
    hubReply: (id, ok, json) => replies.set(id, { ok: ok === "true", body: JSON.parse(json) }),
    hideAll: () => focused++
  }, store, setItem);
  return {
    w,
    get focused() { return focused; },
    rpc: async (acct, method, path, body = null) => {
      const id = String(++seq);
      await w.__hubRpc({ id, acct, method, path, body: JSON.stringify(body) });
      return replies.get(id);
    }
  };
}

test("安卓 hub：初始化、建账号、配置版本、启动下发凭据", async () => {
  const calls = [];
  const native = {
    startGame: (j) => calls.push(["startGame", JSON.parse(j)]),
    stopGame: (id) => calls.push(["stopGame", id]),
    hideAll: () => calls.push(["hideAll"]),
    showGame: (id) => calls.push(["showGame", id]),
    hubReply: (id, ok, json) => calls.push(["hubReply", id, ok, json]),
    serverCfg: () => JSON.stringify({ ser21: { name: "天秤区", url: "ws://x" } })
  };
  const w = makeHub(native, new Map(), undefined, false);
  await w.__hubReady;

  const list = await w.__hubApi("/api/accounts");
  assert.deepEqual(list, []);

  const made = await w.__hubApi("/api/accounts", {
    method: "POST",
    body: { url: "http://dy.dygame.net/h5/?uid=U2&pwd=p2", headless: true }
  });
  assert.equal(made.label, "天秤区"); /* 从 serverCfg 取服务器名 */
  assert.equal(made.ser, "ser21");

  await assert.rejects(
    () => w.__hubApi("/api/accounts", { method: "POST", body: { url: "http://dy.dygame.net/h5/?uid=U2&pwd=x" } }),
    /duplicate uid/
  );

  const cfg1 = await w.__hubApi(`/api/accounts/${made.id}/config`);
  const v1 = cfg1.version;
  const farm = Object.assign({}, cfg1.effective.farm, { route: ["南", "北"] });
  await w.__hubApi(`/api/accounts/${made.id}/config`, { method: "PUT", body: { farm } });
  const cfg2 = await w.__hubApi(`/api/accounts/${made.id}/config`);
  assert.ok(cfg2.version > v1);
  assert.deepEqual(cfg2.effective.farm.route, ["南", "北"]);

  await w.__hubApi(`/api/accounts/${made.id}/control`, { method: "POST", body: { action: "start" } });
  const start = calls.find((c) => c[0] === "startGame");
  assert.ok(start, "startGame 应被调用");
  assert.equal(start[1].uid, "U2");
  assert.equal(start[1].ser, "ser21");

  /* 机器人经原生桥取配置 */
  await w.__hubRpc({ acct: made.id, method: "GET", path: "/api/config", body: null, id: "7" });
  const reply = calls.find((c) => c[0] === "hubReply");
  assert.equal(reply[1], "7");
  assert.equal(reply[2], "true");
  const payload = JSON.parse(reply[3]);
  assert.deepEqual(payload.effective.farm.route, ["南", "北"]);

  /* 状态与日志 */
  await w.__hubRpc({ acct: made.id, method: "POST", path: "/api/state", body: JSON.stringify({ room: "石牢八" }), id: "8" });
  await w.__hubRpc({ acct: made.id, method: "POST", path: "/api/log", body: JSON.stringify([{ level: "info", msg: "hi" }]), id: "9" });
  const entries = (await w.__hubApi("/api/log?acct=" + encodeURIComponent(made.id) + "&since=0")).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].msg, "hi");

  const st = (await w.__hubApi("/api/accounts")).find((a) => a.id === made.id);
  assert.equal(st.state.room, "石牢八");

  /* 控制返回的 version/run */
  const ctrl = await w.__hubApi("/api/accounts/" + encodeURIComponent(made.id) + "/control", { method: "POST", body: { action: "pause" } });
  assert.equal(ctrl, true);
  await w.__hubRpc({ acct: made.id, method: "GET", path: "/api/control", body: null, id: "10" });

  const lifeCalls = calls.length;
  const lifePath = `/api/accounts/${made.id}/control`;
  await w.__hubApi(lifePath, { method: "POST", body: { action: "restart" } });
  await w.__hubApi(lifePath, { method: "POST", body: { action: "stop" } });
  assert.deepEqual(calls.slice(lifeCalls).map(([action]) => action), ["stopGame", "startGame", "stopGame"]);
});

test("安卓悬浮框：状态快照汇总运行/暂停/启动数据与账号详情", async () => {
  const store = new Map();
  const { w, rpc } = makeGameHub(store);
  await w.__hubReady;
  const other = await w.__hubApi("/api/accounts", { method: "POST", body: { label: "小号" } });

  w.__hubStatus("acc1", "running");
  w.__hubStatus(other.id, "starting");
  await rpc("acc1", "POST", "/api/state", {
    room: "石牢八",
    battle: { enemyName: "毒狼", selfHp: 40, selfMaxHp: 100, selfMp: 15, selfMaxMp: 60 },
    stats: { hp: 90, hpMax: 100, mp: 30, mpMax: 60 },
    run: true,
    pickups: [{ t: 1, name: "光明之印碎片" }]
  });
  await rpc("acc1", "POST", "/api/log", [
    { level: "info", msg: "点击怪物" },
    { level: "warn", msg: "自动刷新" }
  ]);

  let data = JSON.parse(w.__hubOverlayData());
  assert.equal(data.total, 2);
  assert.equal(data.running, 1);
  assert.equal(data.starting, 1);
  assert.equal(data.accounts[0].room, "石牢八");
  assert.equal(data.accounts[0].enemy, "毒狼");
  assert.equal(data.accounts[0].hp, 40);
  assert.equal(data.accounts[0].mp, 15);
  assert.equal(data.accounts[0].statusText, "运行中");
  assert.equal(data.accounts[0].pickups, 1);
  assert.equal(data.accounts[0].log.msg, "自动刷新");
  assert.equal(data.accounts[0].log.level, "warn");
  assert.equal(typeof data.accounts[0].log.t, "number");

  await rpc("acc1", "POST", "/api/state", {
    room: "广场",
    stats: { hp: 70, hpMax: 100, mp: 20, mpMax: 50 },
    run: true
  });
  data = JSON.parse(w.__hubOverlayData());
  assert.equal(data.accounts[0].hp, 70);
  assert.equal(data.accounts[0].mp, 20);

  await w.__hubApi("/api/accounts/acc1/control", { method: "POST", body: { action: "pause" } });
  data = JSON.parse(w.__hubOverlayData());
  assert.equal(data.running, 0);
  assert.equal(data.paused, 1);
  assert.equal(data.accounts[0].paused, true);
  assert.equal(data.accounts[0].statusText, "已暂停");

  w.__hubStatus("acc1", "stopped");
  w.__hubStatus(other.id, "error");
  data = JSON.parse(w.__hubOverlayData());
  assert.equal(data.running, 0);
  assert.equal(data.paused, 0);
  assert.equal(data.stopped, 1);
  assert.equal(data.error, 1);

  await w.__hubApi("/api/accounts/acc1", { method: "DELETE" });
  await w.__hubApi(`/api/accounts/${other.id}`, { method: "DELETE" });
  data = JSON.parse(w.__hubOverlayData());
  assert.equal(data.total, 0);
  assert.deepEqual(data.accounts, []);
});

test("安卓 hub：新账号默认配置所有勾选项都关闭", async () => {
  const native = {
    startGame: () => {}, stopGame: () => {}, hideAll: () => {}, showGame: () => {}, hubReply: () => {},
    serverCfg: () => JSON.stringify({ ser21: { name: "天秤区" } })
  };
  const w = makeHub(native);
  await w.__hubReady;
  const created = await w.__hubApi("/api/accounts", { method: "POST", body: { ser: "ser21" } });
  const cfg = await w.__hubApi(`/api/accounts/${created.id}/config`);
  const farm = cfg.effective.farm;
  for (const k of ["enabled", "fight", "skipElite", "pickup", "pickupBooks", "pickupGems"]) {
    assert.equal(farm[k], false, k);
  }
  assert.equal(farm.potions.hp.enabled, false);
  assert.equal(farm.potions.mp.enabled, false);
  assert.deepEqual(farm.route, []);
  assert.equal(farm.routeMode, "stay");
  assert.ok(cfg.effective.rules.length > 0);
  assert.ok(cfg.effective.rules.every((r) => r.enabled === false));
});

test("安卓 hub：区服不限于 serverCfg，支持手动 ser 与通行证区服", async () => {
  const native = {
    startGame: () => {}, stopGame: () => {}, hideAll: () => {}, showGame: () => {}, hubReply: () => {},
    serverCfg: () => JSON.stringify({ ser21: { name: "天秤区" } }),
    resolvePassport: (req) => {
      const r = JSON.parse(req);
      if (r.serverName === "新服") return JSON.stringify({ uid: "U7", pwd: "P7", ser: "ser30" });
      return null;
    }
  };
  const w = makeHub(native);
  await w.__hubReady;
  const added = await w.__hubApi("/api/accounts", { method: "POST", body: { ser: "SER99" } });
  assert.equal(added.ser, "ser99");
  await assert.rejects(
    () => w.__hubApi("/api/accounts", { method: "POST", body: { serverName: "不存在区" } }),
    /unknown server/
  );
  const edited = await w.__hubApi("/api/accounts", { method: "POST", body: { id: added.id, serverName: "ser98" } });
  assert.equal(edited.ser, "ser98");
  const passport = await w.__hubApi("/api/accounts", {
    method: "POST",
    body: { url: "http://dy.dygame.net/cardh.php?name=u&pwd=p", serverName: "新服" }
  });
  assert.equal(passport.ser, "ser30");
  const moved = await w.__hubApi("/api/accounts", { method: "POST", body: { id: passport.id, serverName: "新服" } });
  assert.equal(moved.ser, "ser30");
});

test("安卓 hub：账号设置只更新备注/地址/服务器并保留凭据", async () => {
  const native = {
    startGame: () => {}, stopGame: () => {}, hideAll: () => {}, showGame: () => {}, hubReply: () => {},
    serverCfg: () => JSON.stringify({ ser21: { name: "天秤区" }, ser2: { name: "永恒区" } })
  };
  const w = makeHub(native);
  await w.__hubReady;
  const servers = await w.__hubApi("/api/servers");
  assert.deepEqual(servers, [{ ser: "ser2", name: "永恒区" }, { ser: "ser21", name: "天秤区" }]);
  const added = await w.__hubApi("/api/accounts", { method: "POST", body: { ser: "ser2" } });
  assert.equal(added.ser, "ser2");
  assert.equal(added.label, "永恒区");
  const before = await w.__hubApi("/api/accounts/acc1");
  const edited = await w.__hubApi("/api/accounts", {
    method: "POST",
    body: { id: "acc1", label: "新备注", url: "http://example.test/login", serverName: "永恒区" }
  });
  assert.equal(edited.label, "新备注");
  assert.equal(edited.ser, "ser2");
  const after = await w.__hubApi("/api/accounts/acc1");
  assert.equal(after.url, "http://example.test/login");
  assert.equal(after.uid, before.uid);
  assert.equal(after.pwd, before.pwd);
  assert.equal(after.serverName, "永恒区");
});

test("安卓 hub：方案应用清空覆盖、导出", async () => {
  const native = {
    startGame: () => {},
    stopGame: () => {},
    hideAll: () => {},
    showGame: () => {},
    hubReply: () => {},
    serverCfg: () => JSON.stringify({ ser21: { name: "天秤区" } })
  };
  const w = makeHub(native);
  await w.__hubReady;

  await w.__hubApi("/api/accounts/acc1/config", { method: "PUT", body: { farm: { route: ["东"] } } });
  let cfg = await w.__hubApi("/api/accounts/acc1/config");
  assert.deepEqual(cfg.overrides.farm.route, ["东"]);

  await w.__hubApi("/api/accounts/acc1/apply-profile", { method: "POST", body: { profileId: "default" } });
  cfg = await w.__hubApi("/api/accounts/acc1/config");
  assert.deepEqual(cfg.overrides, {});
  assert.notDeepEqual(cfg.effective.farm.route, ["东"]);
});

test("安卓 hub：只提交改动的字段不会冲掉已有覆盖", async () => {
  const native = {
    startGame: () => {}, stopGame: () => {}, hideAll: () => {}, showGame: () => {},
    hubReply: () => {}, serverCfg: () => JSON.stringify({ ser21: { name: "天秤区" } })
  };
  const w = makeHub(native);
  await w.__hubReady;

  await w.__hubApi("/api/accounts/acc1/config", { method: "PUT", body: { farm: { potions: { hp: { enabled: true, pct: 70 } } } } });
  await w.__hubApi("/api/accounts/acc1/config", { method: "PUT", body: { farm: { route: ["南"] } } });
  const cfg = await w.__hubApi("/api/accounts/acc1/config");
  assert.equal(cfg.overrides.farm.potions.hp.pct, 70);
  assert.deepEqual(cfg.overrides.farm.route, ["南"]);
});

test("安卓游戏桥：首个请求各有页面标识，导航后迟到回复不会交给新页面", async () => {
  const src = fs.readFileSync("android/assets/bridge.js", "utf8");
  function openPage(page) {
    const calls = [];
    let pagehide;
    const win = {
      __DYBOT: { page },
      addEventListener: (event, cb) => { if (event === "pagehide") pagehide = cb; },
      DyBotHostInput: { rpc: (...args) => calls.push(args) }
    };
    new Function("window", src)(win);
    return { win, calls, hide: () => pagehide() };
  }
  const first = openPage("first-page");
  const second = openPage("second-page");
  const a = first.win.DyBotHost.api("first", "/api/config");
  const b = second.win.DyBotHost.api("second", "/api/config");
  const [aPage, , , , aId] = first.calls[0];
  const [bPage, , , , bId] = second.calls[0];
  assert.equal(aPage, "first-page");
  assert.equal(bPage, "second-page");
  assert.notEqual(aId, bId);
  second.win.__dybotReply(aId, true, '"wrong"');
  first.win.__dybotReply(aId, true, '"first"');
  second.win.__dybotReply(bId, true, '"second"');
  assert.deepEqual(await Promise.all([a, b]), ["first", "second"]);

  const pending = first.win.DyBotHost.api("first", "/api/control");
  const oldId = first.calls[1][4];
  const closed = assert.rejects(pending, /game page closed/);
  first.hide();
  await closed;
  await assert.rejects(first.win.DyBotHost.api("first", "/api/control"), /game page closed/);
  assert.equal(first.calls.length, 2);

  const next = openPage("reloaded-first-page");
  const fresh = next.win.DyBotHost.api("first", "/api/control");
  next.win.__dybotReply(oldId, true, '"stale"');
  next.win.__dybotReply(next.calls[0][4], true, '"fresh"');
  assert.equal(await fresh, "fresh");
});

test("安卓游戏 RPC：只开放精确接口，学习记录只能替换调用账号的指定字段", async () => {
  const { w, rpc } = makeGameHub();
  const other = await w.__hubApi("/api/accounts", { method: "POST", body: { label: "账号二" } });
  const firstCfg = "/api/accounts/acc1/config";
  const otherCfg = `/api/accounts/${other.id}/config`;
  const learnedPath = "/api/dungeon/learned";
  await w.__hubApi(firstCfg, { method: "PUT", body: { farm: { dungeon: { enabled: true, learned: { mishi: { 0: "旧房间" } } } } } });
  await w.__hubApi(otherCfg, { method: "PUT", body: { farm: { dungeon: { learned: { mishi: { 0: "另一个账号" } } } } } });

  for (const [method, path] of [
    ["GET", "/api/accounts/acc1"], ["GET", "/api/accounts"], ["DELETE", `/api/accounts/${other.id}`],
    ["PUT", firstCfg], ["PUT", otherCfg], ["GET", "/api/log"], ["POST", "/api/config"],
    ["GET", "/api/state?acct=acc1"], ["GET", "/api/state/../config"],
    ["GET", "https://example.test/api/config"], ["GET", learnedPath]
  ]) {
    const reply = await rpc("acc1", method, path);
    assert.deepEqual(reply, { ok: false, body: { error: "game route forbidden" } }, `${method} ${path}`);
  }
  assert.equal((await rpc("missing", "POST", "/api/log", { msg: "invalid" })).ok, false);
  assert.equal((await rpc("acc1", "POST", "/api/self/control", { action: "stop" })).ok, false);
  assert.equal((await rpc("acc1", "POST", "/api/state", { acct: other.id, room: "当前账号" })).ok, true);
  assert.equal((await rpc("acc1", "GET", "/api/state")).body.room, "当前账号");
  assert.equal((await rpc(other.id, "GET", "/api/state")).body, null);

  for (const malformed of [[], { mishi: { "01": "房间" } }, { mishi: { 0: 11 } }, JSON.parse('{"__proto__":{"0":"房间"}}')]) {
    assert.equal((await rpc("acc1", "PUT", learnedPath, malformed)).ok, false);
  }
  const nextLearned = { mishi: { 2: "新房间" } };
  assert.deepEqual(await rpc("acc1", "PUT", learnedPath, nextLearned), { ok: true, body: { ok: true } });
  const first = await w.__hubApi(firstCfg);
  assert.deepEqual(first.overrides.farm.dungeon, { enabled: true, learned: nextLearned });
  assert.deepEqual((await w.__hubApi(otherCfg)).overrides.farm.dungeon.learned, { mishi: { 0: "另一个账号" } });
  assert.equal((await rpc("acc1", "PUT", learnedPath, {})).ok, true);
  assert.deepEqual((await rpc("acc1", "GET", "/api/config")).body.effective.farm.dungeon.learned, {});
});

test("安卓控制：每次显式恢复递增本账号序号，暂停和配置编辑各自独立", async () => {
  const store = new Map();
  const h = makeGameHub(store);
  const { w, rpc } = h;
  const other = await w.__hubApi("/api/accounts", { method: "POST", body: { label: "账号二" } });
  const control = async (acct = "acc1") => (await rpc(acct, "GET", "/api/control")).body;
  const self = async (action) => (await rpc("acc1", "POST", "/api/self/control", { action })).body;
  const dashboard = (action) => w.__hubApi("/api/accounts/acc1/control", { method: "POST", body: { action } });
  const initial = await control();
  assert.equal(initial.resumeVersion, 0);
  assert.deepEqual(await self("pause"), { ok: true, run: false, resumeVersion: 0 });
  assert.deepEqual(await self("focus"), { ok: true, resumeVersion: 0 });
  assert.equal(h.focused, 1);
  assert.equal(await dashboard("resume"), true);
  assert.equal((await control()).resumeVersion, 1);
  assert.deepEqual(await self("resume"), { ok: true, run: true, resumeVersion: 2 });
  assert.deepEqual(await self("resume"), { ok: true, run: true, resumeVersion: 3 });
  assert.equal(await dashboard("pause"), true);
  assert.deepEqual(await control(), { ...initial, run: false, resumeVersion: 3 });
  assert.equal((await control(other.id)).resumeVersion, 0);
  await w.__hubApi("/api/accounts/acc1/config", { method: "PUT", body: { farm: { route: ["南"] } } });
  assert.ok((await control()).version > initial.version);
  assert.equal((await control()).resumeVersion, 3);

  const restored = makeGameHub(store);
  assert.deepEqual((await restored.rpc("acc1", "POST", "/api/self/control", { action: "resume" })).body,
    { ok: true, run: true, resumeVersion: 4 });
});

test("安卓存储：损坏存档保留原文，写失败的拾取记录可以重试", async () => {
  for (const [key, raw] of [["dybot.accounts", "["], ["dybot.profiles", '{"profiles":{}}'], ["dybot.picked", '{"acc1":{"counts":{},"log":null}}']]) {
    const store = new Map([[key, raw]]);
    const { w, rpc } = makeGameHub(store);
    await assert.rejects(w.__hubApi("/api/accounts"), new RegExp(key));
    assert.equal((await rpc("acc1", "GET", "/api/config")).ok, false);
    assert.deepEqual([...store], [[key, raw]]);
  }
  const emptyStore = new Map([["dybot.accounts", '{"accounts":[],"selectedId":null}']]);
  assert.deepEqual(await makeHub({}, emptyStore).__hubApi("/api/accounts"), []);

  const store = new Map();
  let rejectWrite = false;
  const { w, rpc } = makeGameHub(store, (key, raw) => {
    if (rejectWrite) throw new Error("storage full");
    store.set(key, raw);
  });
  await w.__hubReady;
  const sample = { pickups: [{ t: 1, name: "道具" }] };
  rejectWrite = true;
  assert.deepEqual(await rpc("acc1", "POST", "/api/state", sample), { ok: false, body: { error: "storage full" } });
  assert.equal((await rpc("acc1", "GET", "/api/state")).body, null);
  assert.equal((await rpc("acc1", "POST", "/api/self/control", { action: "resume" })).ok, false);
  assert.equal((await rpc("acc1", "GET", "/api/control")).body.resumeVersion, 0);
  rejectWrite = false;
  assert.equal((await rpc("acc1", "POST", "/api/state", sample)).ok, true);
  assert.equal((await rpc("acc1", "POST", "/api/state", sample)).ok, true);
  assert.equal((await w.__hubApi("/api/accounts"))[0].state.pickupCounts["道具"], 1);
});

test("安卓游戏页自动刷新记录写入日志页", async () => {
  const w = makeHub({});
  await w.__hubReady;
  w.__hubLog("acc1", "warn", "游戏页面 5 秒未就绪，自动刷新（第 1/3 次）");
  const result = await w.__hubApi("/api/log?acct=acc1");
  assert.deepEqual(result.entries.map((entry) => [entry.level, entry.msg]), [
    ["warn", "游戏页面 5 秒未就绪，自动刷新（第 1/3 次）"]
  ]);
});

test("安卓账号停止或重启会清空独立拾取快照", async () => {
  const calls = [];
  const w = makeHub({
    startGame: (json) => calls.push(["start", JSON.parse(json).id]),
    stopGame: (id) => calls.push(["stop", id]),
    hideAll: () => {}, showGame: () => {}, hubReply: () => {}, serverCfg: () => "{}"
  });
  await w.__hubReady;
  const other = await w.__hubApi("/api/accounts", { method: "POST", body: { label: "第二账号" } });
  await w.__hubRpc({ acct: "acc1", method: "POST", path: "/api/state", body: JSON.stringify({ pickups: [{ t: 1, name: "一号掉落" }], pickupCounts: { "一号掉落": 1 } }), id: "pickup" });
  let first = (await w.__hubApi("/api/accounts")).find((a) => a.id === "acc1");
  assert.equal(first.state.pickups[0].name, "一号掉落");
  await w.__hubApi("/api/accounts/acc1/control", { method: "POST", body: { action: "stop" } });
  first = (await w.__hubApi("/api/accounts")).find((a) => a.id === "acc1");
  assert.equal(first.state, null);
  await w.__hubApi("/api/accounts/acc1/control", { method: "POST", body: { action: "start" } });
  const second = (await w.__hubApi("/api/accounts/" + encodeURIComponent(other.id) + "/control", { method: "POST", body: { action: "start" } }));
  assert.equal(second, true);
  const accounts = await w.__hubApi("/api/accounts");
  assert.equal(accounts.find((a) => a.id === "acc1").state, null);
  assert.equal(accounts.find((a) => a.id === other.id).state, null);
  assert.deepEqual(calls.map((x) => x[0] + ":" + x[1]), ["stop:acc1", "start:acc1", "start:" + other.id]);
});
