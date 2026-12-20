import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { Script } from "node:vm";
import DYDungeon from "../bot/dungeons.js";
import DYParse from "../bot/parse.js";

const core = new Script(readFileSync(new URL("../bot/core.js", import.meta.url), "utf8"));
const rect = { left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500 };

async function setup({ farm = {}, rules = [], run = true, mobile = false, touchApi = true } = {}) {
  let now = 100_000;
  const timers = [];
  const intervals = [];
  const clicks = [];
  const dispatched = [];
  const onClick = new Map();
  const events = new Map();
  const messages = [];
  const stage = { stageWidth: 500, stageHeight: 500, $children: [] };
  const schedule = (fn, ms) => timers.push({ at: now + ms, fn });
  const control = { run, resumeVersion: 0, version: 1 };
  const canvas = {
    getBoundingClientRect: () => rect,
    dispatchEvent(event) {
      dispatched.push(event.type);
      let y;
      if (event.type === "mouseup") y = event.clientY;
      else if (event.type === "touchend") y = event.changedTouches[0].pageY;
      else return;
      const node = stage.$children[(y - 85) / 25];
      clicks.push(node.text);
      onClick.get(node.text)?.();
    }
  };
  const context = {
    DYParse, DYDungeon,
    egret: { MainContext: { instance: { stage } }, Capabilities: { isMobile: mobile } },
    location: { origin: "http://localhost" },
    localStorage: { getItem: () => null, setItem() {} },
    Date: class extends Date { static now() { return now; } },
    MouseEvent: class { constructor(type, opts) { Object.assign(this, opts, { type }); } },
    setTimeout: schedule,
    setInterval: (fn) => intervals.push(fn),
    document: {
      readyState: "complete",
      querySelectorAll: () => [canvas],
      body: { appendChild() {} },
      createElement: () => ({
        style: {},
        querySelector: (id) => ({
          style: {}, childNodes: [], insertBefore() {},
          addEventListener: (type, fn) => events.set(id + type, fn)
        })
      }),
      addEventListener() {},
      createEvent: () => ({
        initEvent(type, bubbles, cancelable) { this.type = type; this.bubbles = bubbles; this.cancelable = cancelable; }
      })
    },
    DyBotHost: { async api(_account, path, opts) {
      if (path === "/api/config") {
        return { version: 1, effective: { farm, rules, settings: { minActionMs: 0, jitterMs: 0, loopTickMs: 60_000 } } };
      }
      if (path === "/api/self/control") {
        control.run = opts.body.action === "resume";
        if (control.run) control.resumeVersion++;
      }
      if (path === "/api/control" || path === "/api/self/control") return { ...control };
      if (path === "/api/log") messages.push(...opts.body.map((line) => line.msg));
      return { ok: true };
    } }
  };
  if (mobile && touchApi) {
    context.Touch = class { constructor(opts) { Object.assign(this, opts); } };
    context.TouchEvent = class { constructor(type, opts) { Object.assign(this, opts, { type }); } };
  }
  context.window = context;
  core.runInNewContext(context);
  await setImmediate();
  function scene(...lines) {
    stage.$children = lines.map((line, index) => ({
      text: Array.isArray(line) ? line[0] : line,
      touchEnabled: Array.isArray(line), width: 20, height: 10,
      localToGlobal: () => ({ x: 100, y: 80 + index * 25 })
    }));
  }
  async function tick() {
    let finished = false;
    const pending = context.__dybot.tick().then(() => { finished = true; });
    await setImmediate();
    while (!finished) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift();
      assert.ok(next && next.at < 160_000, "tick should settle before the scheduled loop");
      now = next.at;
      next.fn();
      await setImmediate();
    }
    await pending;
  }
  return {
    clicks, dispatched, onClick, control, messages, scene, schedule, tick, stage,
    state: () => context.__dybot.state(),
    config: () => context.__dybot.config(),
    poll: intervals[0], flush: intervals[1],
    reveal: async (label, opts) => {
      let finished = false, value, error;
      const pending = context.__dybot.revealAndClick(label, opts).then((v) => { value = v; finished = true; }, (e) => { error = e; finished = true; });
      await setImmediate();
      while (!finished) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        assert.ok(next && next.at < 160_000, "reveal should settle before the scheduled loop");
        now = next.at;
        next.fn();
        await setImmediate();
      }
      await pending;
      if (error) throw error;
      return value;
    },
    toggle: async () => { events.get("#dybot-toggleclick")(); await setImmediate(); },
    pause: context.__dybot.pause,
    resume: context.__dybot.resume,
    advance: (ms) => { now += ms; },
  };
}

test("安卓移动端用触摸事件点击画布", async () => {
  const h = await setup({ mobile: true, rules: [{ when: { has: ["等待"] }, then: [{ click: "下一步" }] }] });
  h.scene("等待", ["下一步"]);
  await h.tick();
  assert.deepEqual(h.clicks, ["下一步"]);
  assert.deepEqual(h.dispatched, ["touchstart", "touchend"]);
});

test("安卓无 TouchEvent 构造器时回退到 Event 派发触摸", async () => {
  const h = await setup({ mobile: true, touchApi: false, rules: [{ when: { has: ["等待"] }, then: [{ click: "下一步" }] }] });
  h.scene("等待", ["下一步"]);
  await h.tick();
  assert.deepEqual(h.clicks, ["下一步"]);
  assert.deepEqual(h.dispatched, ["touchstart", "touchend"]);
});

test("舞台尺寸未完成布局时不派发点击", async () => {
  const h = await setup({ mobile: true });
  h.stage.stageWidth = 0;
  h.stage.stageHeight = 0;
  h.scene(["进入世界"]);

  assert.equal(await h.reveal("进入世界"), false);
  assert.deepEqual(h.clicks, []);
  assert.deepEqual(h.dispatched, []);
});

test("关键字拾取不被 VIP 卡阻止项拦截", async () => {
  const h = await setup({ mobile: true, farm: { blocked: ["VIP卡"], pickupNames: ["祈"] } });
  h.scene("等待", ["VIP卡祈愿劵"]);

  assert.equal(await h.reveal("VIP卡祈愿劵", { pickup: true }), true);
  assert.deepEqual(h.clicks, ["VIP卡祈愿劵"]);
});

test("视口修正已在屏幕内时不再把游戏滚动容器推到底部", async () => {
  const h = await setup({ rules: [{ when: { has: ["准备"] }, then: [{ click: "下一步" }] }] });
  const viewport = { scrollV: 0 };
  const scroller = { scrollRect: { x: 0, y: 395 }, viewport };
  const target = {
    text: "下一步", touchEnabled: true, width: 20, height: 10, parent: scroller,
    localToGlobal: () => ({ x: 100, y: 600 })
  };
  h.stage.$children = [
    { text: "准备", touchEnabled: false, localToGlobal: () => ({ x: 100, y: 80 }) },
    {}, {}, {}, {}, target
  ];
  h.stage.$hitTest = (_x, y) => y >= 205 && y <= 215 ? target : null;

  await h.tick();

  assert.deepEqual(h.clicks, ["下一步"]);
  assert.equal(viewport.scrollV, 0);
});

test("暂停期间的动作链被取消，显式继续可清除自动暂停", async () => {
  const h = await setup({ rules: [
    { when: { has: ["等待"] }, then: [{ wait: 1000 }, { click: "下一步" }] },
    { when: { has: ["自动暂停"] }, then: [{ stop: true }, { click: "下一步" }] }
  ] });
  h.scene("等待", ["下一步"]);
  h.schedule(() => { h.control.run = false; return h.poll(); }, 50);
  h.schedule(() => { h.control.run = true; h.control.resumeVersion++; return h.poll(); }, 60);
  await h.tick();
  assert.deepEqual(h.clicks, []);

  h.scene("自动暂停", ["下一步"]);
  await h.tick();
  assert.deepEqual(h.clicks, []);
  h.scene(["进入世界"]);
  await h.poll();
  await h.tick();
  assert.deepEqual(h.clicks, []);
  await h.toggle();
  await h.tick();
  assert.deepEqual(h.clicks, ["进入世界"]);
});

test("启动时暂停和最终按钮禁点仍生效", async () => {
  const h = await setup({ run: false, farm: { blocked: ["购买"] }, rules: [
    { when: { has: ["购买"] }, then: [{ click: "购", contains: true }] }
  ] });
  h.scene(["进入世界"]);
  await h.tick();
  assert.deepEqual(h.clicks, []);
  await h.toggle();
  h.scene(["购买"]);
  await h.tick();
  assert.deepEqual(h.clicks, []);
  h.flush();
  assert.ok(h.messages.includes("已阻止点击: 购买"));
});

test("不移动模式只启用挂机时每五秒点击一次查看", async () => {
  const h = await setup({ farm: { enabled: true, fight: false, pickup: false, routeMode: "stay", route: [] } });
  h.scene("你站在「石牢一」", "东", ["石牢二"], ["查看"]);
  await h.tick();
  h.flush();
  assert.deepEqual(h.clicks, ["查看"]);
  assert.ok(h.messages.some((msg) => msg.includes("不移动模式已启用")));
  assert.ok(h.messages.some((msg) => msg.includes("不移动模式点击「查看」")));
  h.advance(4859);
  await h.tick();
  assert.deepEqual(h.clicks, ["查看"]);
  h.advance(1);
  await h.tick();
  assert.deepEqual(h.clicks, ["查看", "查看"]);
});

test("不移动模式检测不到可点的查看按钮时写出诊断日志", async () => {
  const h = await setup({ farm: { fight: false, routeMode: "stay", route: [] } });
  h.scene("你站在「石牢一」", "查看");
  await h.tick();
  h.advance(15000);
  await h.tick();
  h.flush();
  assert.deepEqual(h.clicks, []);
  assert.ok(h.messages.some((msg) => msg.includes("未检测到可点击的「查看/察看」按钮")));
});

test("不移动模式在战斗中也点击察看并写日志", async () => {
  const h = await setup({ farm: { fight: false, routeMode: "stay", route: [] } });
  h.scene("[怪物]命50/100", ["察看"]);
  await h.tick();
  h.flush();
  assert.deepEqual(h.clicks, ["察看"]);
  assert.ok(h.messages.some((msg) => msg.includes("不移动模式点击「察看」")));
});

test("空路线即使旧配置仍为循环模式也不会选择首个出口", async () => {
  const h = await setup({ farm: { fight: false, routeMode: "loop", route: [] } });
  h.scene("你站在「石牢一」", "东", ["石牢二"], ["查看"]);
  await h.tick();
  assert.deepEqual(h.clicks, ["查看"]);
});

test("单次路线在失败后重试原出口，等待换房后才走下一步", async () => {
  const h = await setup({ farm: { fight: false, routeMode: "once", route: ["东", "西"] } });
  h.scene("你站在「石牢一」", "东", ["石牢二"], "西", ["石牢四"]);
  await h.tick();
  h.onClick.set("石牢二", () => h.schedule(() => {
    h.scene("你站在「石牢二」", "西", ["石牢一"]);
  }, 550));
  await h.tick();
  h.onClick.set("石牢一", () => h.scene("你站在「石牢一」", "东", ["石牢二"]));
  await h.tick();
  await h.tick();
  assert.deepEqual(h.clicks, ["石牢二", "石牢二", "石牢一"]);
});

test("密室副本无需拾取配置也会优先捡光明/黑暗碎片", async () => {
  const h = await setup({ farm: {
    pickup: false,
    pickupNames: [],
    dungeon: { enabled: true, id: "mishi", startStep: 0, keywords: { mishi: { pickup: [], skip: ["碎片"] } } }
  } });
  h.scene("你站在「石牢一」", "发现", ["光明之印碎片1"], ["黑暗中的指引碎片1"], "察看", ["物品"]);
  await h.tick();
  assert.equal(h.clicks[0], "光明之印碎片1");
});

test("副本重复模式：完成后自动重进，全部次数打完切换页面挂机", async () => {
  const h = await setup({ farm: { dungeon: { enabled: true, id: "mishi", startStep: 41, repeat: true, repeatCount: 2 } } });
  h.onClick.set("回到广场", () => h.scene("你站在「广场(传送)」", ["副本冒险"]));
  h.onClick.set("副本冒险", () => h.scene("「副本冒险」", ["立即进入！"]));
  h.onClick.set("立即进入！", () => h.scene("你站在「冰瑶密室」", ["回到广场"]));
  h.scene("你站在「冰瑶密室」", ["回到广场"]);

  async function tickUntil(pred, max = 12) {
    for (let i = 0; i < max; i++) {
      await h.tick();
      h.flush();
      if (pred()) return;
    }
  }
  await tickUntil(() => h.messages.some((m) => m.includes("第 1/2 次完成，继续第 2/2 次")));
  assert.ok(h.messages.some((m) => m.includes("第 1/2 次完成，继续第 2/2 次")));
  await h.tick();
  assert.equal(h.state().dungeonRun, 2);
  assert.equal(h.state().dungeonRuns, 2);

  await tickUntil(() => h.messages.some((m) => m.includes("切换为页面挂机查看模式")));
  assert.ok(h.messages.some((m) => m.includes("已完成 2 次") && m.includes("切换为页面挂机查看模式")));
  assert.deepEqual(h.clicks.filter((x) => x === "回到广场").length, 2);
  const farm = h.config().farm;
  assert.equal(farm.dungeon.startStep, -1);
  assert.equal(farm.dungeon.enabled, false);
  assert.equal(farm.fight, false);
  assert.equal(farm.routeMode, "stay");
  assert.equal(h.control.run, true);
});

test("副本单次完成后切换页面挂机查看", async () => {
  const h = await setup({ farm: { dungeon: { enabled: true, id: "mishi", startStep: 41 } } });
  h.onClick.set("回到广场", () => h.scene("你站在「广场(传送)」", ["副本冒险"]));
  h.scene("你站在「冰瑶密室」", ["回到广场"]);
  await h.tick();
  await h.tick();
  h.flush();
  assert.ok(h.messages.some((m) => m.includes("已完成 1 次") && m.includes("切换为页面挂机查看模式")));
  const farm = h.config().farm;
  assert.equal(farm.dungeon.enabled, false);
  assert.equal(farm.fight, false);
  assert.equal(farm.routeMode, "stay");
  assert.equal(h.control.run, true);
});

for (const failure of ["缺材料", "没有使用按钮", "使用未确认"]) {
  test(`密室 ${failure} 时保留步骤，确认使用后可继续`, async () => {
    const h = await setup({ farm: { dungeon: { enabled: true, startStep: 26 } } });
    const room = () => h.scene("你站在「石牢一」", "南", ["石牢二"], ["物品"]);
    const back = ["返回游戏"];
    const item = ["黑暗中的指引碎片5"];
    h.onClick.set("物品", () => h.scene("「背包」", back, ...(failure === "缺材料" ? [] : [item])));
    h.onClick.set(item[0], () => h.scene("「背包」", back, ...(failure === "没有使用按钮" ? [] : [["使用"]])));
    h.onClick.set(back[0], room);
    room();
    await h.tick(); // 完成清怪动作
    await h.tick();
    await h.tick();
    assert.ok(!h.clicks.includes("石牢二"));
    h.flush();
    const reason = { 缺材料: "背包里没找到", 没有使用按钮: "没找到「使用」按钮", 使用未确认: "未确认使用成功" }[failure];
    assert.ok(h.messages.some((msg) => msg.includes(reason) && msg.endsWith("暂停副本")));

    await h.toggle();
    h.onClick.set("物品", () => h.scene("「背包」", back, item));
    h.onClick.set(item[0], () => h.scene("「背包」", back, ["使用"]));
    h.onClick.set("使用", () => h.scene("合成成功！", back));
    await h.tick();
    await h.tick();
    assert.equal(h.clicks.at(-1), "石牢二");
  });
}

test("密室合成第一次失败时自动重试并继续副本", async () => {
  const h = await setup({ farm: { dungeon: { enabled: true, startStep: 26 } } });
  const room = () => h.scene("你站在「石牢一」", "南", ["石牢二"], ["物品"]);
  const back = ["返回游戏"];
  const item = ["黑暗中的指引碎片5"];
  let uses = 0;
  h.onClick.set("物品", () => h.scene("「背包」", back, item));
  h.onClick.set(item[0], () => h.scene("「背包」", back, ["使用"]));
  h.onClick.set("使用", () => {
    uses++;
    h.scene(uses === 1 ? "合成失败" : "合成成功！", back, uses === 1 ? item : []);
  });
  h.onClick.set(back[0], room);
  room();
  await h.tick();
  await h.tick();
  await h.tick();
  assert.equal(uses, 2, JSON.stringify({ uses, clicks: h.clicks, messages: h.messages }));
  assert.ok(!h.messages.some((msg) => msg.includes("已重试 3 次，暂停副本")));
  assert.equal(h.clicks.at(-1), "石牢二");
});
