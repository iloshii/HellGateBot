import { test } from "node:test";
import assert from "node:assert/strict";
import D from "../bot/dungeons.js";

const d = D.byId("mishi");

test("密室脚本：42 步，方向覆盖东南西北", () => {
  assert.equal(d.steps.length, 42);
  const dirs = d.steps.map((s) => s.go).filter(Boolean);
  assert.equal(dirs.length, 41);
  assert.deepEqual(dirs, "南南南东东东北北南南西西南东东北南南北西西西南南东东南东北南西西西北南南东东南西西".split(""));
  assert.ok(d.steps[41].done);
});

test("密室脚本：关键怪与掉落在对应房间", () => {
  const at = (i) => d.steps[i];
  assert.deepEqual(at(4).kill, "all");           // 毒狼：光明之印碎片1
  assert.equal(at(4).note, "毒狼 → 光明之印碎片1");
  assert.deepEqual(at(7).kill, "all");           // 狰狞
  assert.deepEqual(at(13).kill, ["守护领主"]);
  assert.deepEqual(at(13).enter, ["密室楼梯一", "前往般若殿"]);
  assert.deepEqual(at(15).kill, ["守护都尉", "守护督卫"]);
  assert.deepEqual(at(16).kill, ["守护爪魔"]);
  assert.deepEqual(at(18).kill, ["守护甲兽"]);
  assert.deepEqual(at(23).kill, ["武装恶魔"]);
  assert.deepEqual(at(26).kill, ["魔族队长"]);
  assert.equal(at(26).use, "黑暗中的指引");
  assert.deepEqual(at(27).enter, ["密室楼梯二", "前往清心殿"]);
  assert.deepEqual(at(33).kill, ["魔能卫士"]);
  assert.equal(at(34).use, "光明");
  assert.deepEqual(at(36).enter, ["密室楼梯三", "前往阴风室"]);
  assert.deepEqual(at(38).enter, ["最后的大门", "前往修罗殿"]);
  assert.deepEqual(at(38).after, ["恶灵妖火"]);
  assert.deepEqual(at(41).kill, ["幽怨魔皇"]);
});

test("动作展开顺序：打怪 → 进门 → 再打 → 用物品", () => {
  assert.deepEqual(D.actionsOf(d.steps[38]).map((a) => a.type), ["kill", "enter", "kill"]);
  assert.deepEqual(D.actionsOf(d.steps[26]).map((a) => a.type), ["kill", "use"]);
  assert.deepEqual(D.actionsOf(d.steps[41]).map((a) => a.type), ["kill", "done"]);
  assert.deepEqual(D.actionsOf(d.steps[0]).map((a) => a.type), []);
});

test("按已记录房间名找回步骤", () => {
  const learned = { 2: "小流室", 3: "驽马场", 4: "晨露殿" };
  assert.equal(D.matchRoom(learned, "驽马场"), 3);
  assert.equal(D.matchRoom(learned, "晨露殿"), 4);
  assert.equal(D.matchRoom(learned, "晨露殿的某个角落"), 4);
  assert.equal(D.matchRoom(learned, "不存在"), -1);
  assert.equal(D.matchRoom(null, "驽马场"), -1);
});
