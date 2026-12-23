import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parseLines } = require("../bot/parse.js");

test("战斗界面解析", () => {
  const lines = [
    "[己]命354/527", "+", "魔6497/6497", "+", "[石人]命530/530",
    "准备【霜冻之星】", "察看", "环境", "群聊", "技能", "状态", "逃跑",
    "你向石人发起攻击!"
  ];
  const s = parseLines(lines);
  assert.deepEqual(s.battle, {
    selfHp: 354, selfMaxHp: 527, selfMp: 6497, selfMaxMp: 6497,
    enemyName: "石人", enemyHp: 530, enemyMaxHp: 530, prepared: "霜冻之星"
  });
  assert.equal(s.room, null);
  assert.deepEqual(s.monsters, []);
  assert.deepEqual(s.drops, []);
});

test("宠物魔力行不覆盖自身魔力", () => {
  const s = parseLines([
    "[己]命18991/43519", "+", "魔43234/43234", "+", "神力5",
    "[宠]命4336/4336", "+", "魔4310/4310", "+"
  ]);
  assert.equal(s.battle.selfMp, 43234);
  assert.equal(s.battle.selfMaxMp, 43234);
});

test("宠物行不算敌人", () => {
  const s = parseLines(["[己]命100/100", "魔50/50", "[宠]命4336/4336", "魔4310/4310"]);
  assert.equal(s.battle.enemyName, null);
  assert.equal(s.battle.enemyHp, null);
});

test("房间界面解析：房间 / 怪物计数 / 掉落", () => {
  const lines = ["你站在「石牢三」", "遇到", "◆石人", "×20", "发现", "小瓶生命药水", "察看"];
  const s = parseLines(lines);
  assert.equal(s.room, "石牢三");
  assert.deepEqual(s.monsters, [{ name: "◆石人", count: 20 }]);
  assert.deepEqual(s.drops, ["小瓶生命药水"]);
});

test("属性面板解析：等级 / 经验 / 生命", () => {
  const s = parseLines(["等级:437", "经验:928989096", "生命:315/527"]);
  assert.equal(s.stats.level, 437);
  assert.equal(s.stats.exp, 928989096);
  assert.equal(s.stats.hp, 315);
  assert.equal(s.stats.hpMax, 527);
});

test("弹层识别：安全提示 / 药囊已满 / 捡取物品 / VIP / 掉线", () => {
  assert.equal(parseLines(["【安全提示】", "设置密码锁", "下次再说"]).modal, "safety");
  assert.equal(parseLines(["药囊已满", "返回游戏"]).modal, "bagFull");
  assert.equal(parseLines(["捡取物品", "小瓶生命药水", "拾取"]).modal, "pickup");
  assert.equal(
    parseLines(["本区挂机系统只对VIP会员开放。", "返回游戏"]).modal,
    "vip"
  );
  assert.equal(parseLines(["连接已断开", "重新登陆"]).sessionLost, true);
  assert.equal(parseLines(["石牢三", "攻击"]).modal, null);
  assert.equal(parseLines(["石牢三"]).sessionLost, false);
});

test("可点文本过滤：仅 touchEnabled 的掉落与怪物计入", () => {
  const lines = ["你站在「石牢四」", "遇到", "◆石人", "×3", "发现", "小瓶生命药水", "察看"];
  const s = parseLines(lines, ["攻击", "察看"]);
  assert.deepEqual(s.monsters, []);
  assert.deepEqual(s.drops, []);
  assert.deepEqual(s.labels, ["攻击", "察看"]);
});

test("你来在 + 面板标题 + 金币", () => {
  const s = parseLines(["你来在「石牢三」", "「背包」", "金币:12345"]);
  assert.equal(s.room, "石牢三");
  assert.equal(s.panel, "背包");
  assert.equal(s.stats.gold, 12345);
});

test("捡取面板同时报药囊已满时，按 bagFull 优先（真实界面）", () => {
  const s = parseLines(["设置", "「捡取物品」", "药囊已满！", "返回", "返回游戏"]);
  assert.equal(s.panel, "捡取物品");
  assert.equal(s.modal, "bagFull");
  assert.equal(s.fullKind, "potion");
});

test("物品栏/物品箱满也识别为 bagFull（和药囊区分）", () => {
  const a = parseLines(["「捡取物品」", "你的物品栏已经满了，无法拾取", "返回", "返回游戏"]);
  assert.equal(a.modal, "bagFull");
  assert.equal(a.fullKind, "item");
  const b = parseLines(["物品箱已满", "返回游戏"]);
  assert.equal(b.modal, "bagFull");
  assert.equal(b.fullKind, "item");
});

test("出口解析：方向 + 可点的房间名", () => {
  const lines = [
    "你站在「石牢三」", "遇到", "◆石人", "×20", "发现", "小瓶生命药水", "察看",
    "从这里出发：", "东", "石牢二", "西", "石牢四"
  ];
  const s = parseLines(lines, ["察看", "石牢二", "石牢四"]);
  assert.deepEqual(s.exits, [
    { dir: "东", room: "石牢二", label: "石牢二" },
    { dir: "西", room: "石牢四", label: "石牢四" }
  ]);
});

test("房间两种说法 + 无「从这里出发」标记时的出口", () => {
  const a = parseLines(["你来到「石牢四」", "遇到", "石人", "×20", "察看"]);
  assert.equal(a.room, "石牢四");
  const b = parseLines(["你来到「石牢四」", "东", "石牢三", "西", "石牢五"], ["石牢三", "石牢五"]);
  assert.deepEqual(b.exits, [
    { dir: "东", room: "石牢三", label: "石牢三" },
    { dir: "西", room: "石牢五", label: "石牢五" }
  ]);
});

test("非本人物品弹层", () => {
  const s = parseLines(["设置", "这不是你打落的物品！", "返回游戏"]);
  assert.equal(s.modal, "notMine");
});

test("角色选择页的「重新登陆」不算掉线", () => {
  const s = parseLines(["设置", "[公告]", "暂无公告", "进入世界", "|", "角色管理", "重新登陆"]);
  assert.equal(s.sessionLost, false);
  assert.equal(parseLines(["连接已断开"]).sessionLost, true);
});

test("遇见里带数量的才是怪，其它是玩家", () => {
  const lines = ["你站在「石牢五」", "遇见", "金人", "×14", "狗运选手", "刀刀暴击", "发现", "银项链", "察看"];
  const s = parseLines(lines, ["金人", "狗运选手", "刀刀暴击", "银项链", "察看"]);
  assert.deepEqual(s.monsters, [{ name: "金人", count: 14 }]);
  assert.deepEqual(s.players, ["狗运选手", "刀刀暴击"]);
  assert.deepEqual(s.drops, ["银项链"]);
});

test("没有任何数量标记时退化为全部算怪", () => {
  const s = parseLines(["你站在「X」", "遇到", "石人", "察看"]);
  assert.deepEqual(s.monsters, [{ name: "石人", count: 1 }]);
  assert.deepEqual(s.players, []);
});

test("属性面板的魔力值", () => {
  const s = parseLines(["等级:437", "生命:315/527", "魔力:2359/6497"]);
  assert.equal(s.stats.hp, 315);
  assert.equal(s.stats.mp, 2359);
  assert.equal(s.stats.mpMax, 6497);
});

test("地上一堆物品全部解析，非可点文本不入列表", () => {
  const lines = ["你站在「石牢八」", "遇到", "◆石人", "×18", "发现",
    "小瓶生命药水", "《逆刃术》", "湛蓝结晶", "某人的尸体", "察看"];
  const s = parseLines(lines, ["◆石人", "察看", "小瓶生命药水", "《逆刃术》", "湛蓝结晶"]);
  assert.deepEqual(s.drops, ["小瓶生命药水", "《逆刃术》", "湛蓝结晶"]);
  assert.deepEqual(s.monsters, [{ name: "◆石人", count: 18 }]);
});
