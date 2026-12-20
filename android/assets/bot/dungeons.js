/* 副本脚本：每个副本是一串「房间步骤」。
   step = {
     go:   "南"                 离开本房间走的方向（最后一步用 done）
     kill: "all" | ["怪名"...]   进房间后要打的怪（不写=不打）
     attack: "group" | "single" 该步骤目标页使用的攻击方式
     enter:["密室楼梯一","前往般若殿"]   打完点这两个按钮进入下一个场景
     after:["怪名"]              进入新场景后还要打的怪
     use:  "黑暗中的指引"        打开背包从最后一页往前找，使用含该词的物品后返回游戏
     note: "备注"
     done: true                 副本收尾：点方向直到出现「回到广场」并点击
   } */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DYDungeon = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var DIRS = ["北", "东北", "东", "东南", "南", "西南", "西", "西北", "上", "下"];

  var MISHI = {
    id: "mishi",
    name: "密室",
    note: "光明碎片 1-3 由毒狼/狰狞/沉毒腐蝎掉；黑暗中的指引碎片 1-5 后合成开启",
    steps: [
      /* 0 入口 */ { room: "入口", go: "南", note: "副本入口" },
      { room: "积善殿", go: "南", kill: "all" },
      { room: "小流室", go: "南", kill: "all" },
      { room: "驽马场", go: "东", kill: "all" },
      { room: "晨露殿", go: "东", kill: "all", note: "毒狼 → 光明之印碎片1" },
      { room: "苍月小道", go: "东", kill: "all" },
      { room: "紫阳殿", go: "北", kill: "all" },
      { room: "伏虎密室", go: "北", kill: "all", note: "狰狞 → 光明之印碎片2" },
      { room: "丘密室", go: "南", kill: "all", note: "到此为止每间都清怪；之后只打指定怪" },
      { room: "伏虎密室", go: "南" },
      { room: "紫阳殿", go: "西" },
      { room: "苍月小道", go: "西" },
      { room: "晨露殿", go: "南" },
      { room: "弘法室", go: "东", kill: ["守护领主"], enter: ["密室楼梯一", "前往般若殿"], note: "般若殿" },
      { room: "百战小道", go: "东" },
      { room: "猛狞室", go: "北", kill: ["守护都尉", "守护督卫"], note: "黑暗中的指引碎片 1" },
      { room: "破军殿", go: "南", kill: ["守护爪魔"], note: "黑暗中的指引碎片 2" },
      { room: "猛狞室", go: "南" },
      { room: "幻月殿", go: "北", kill: ["守护甲兽"], note: "黑暗中的指引碎片 3" },
      { room: "猛狞室", go: "西" },
      { room: "百战小道", go: "西" },
      { room: "般若殿", go: "西" },
      { room: "逸云小道", go: "南" },
      { room: "抹风小道", go: "南", kill: ["武装恶魔"], note: "黑暗中的指引碎片 4" },
      { room: "补天小屋", go: "东" },
      { room: "飘渺室", go: "东" },
      { room: "尖顿室", go: "南", kill: ["魔族队长"], use: "黑暗中的指引", note: "黑暗中的指引碎片 5 → 背包使用" },
      { room: "不眠门", go: "东", kill: ["魔族机关人"], enter: ["密室楼梯二", "前往清心殿"], note: "清心殿" },
      { room: "坚体小道", go: "北" },
      { room: "凝神殿", go: "南", kill: ["幽灵守卫"] },
      { room: "坚体小道", go: "西" },
      { room: "清心殿", go: "西" },
      { room: "真气殿", go: "西" },
      { room: "益血殿", go: "北", kill: ["魔能卫士"], note: "魔能卫士" },
      { room: "玉香殿", go: "南", kill: ["沉毒腐蝎"], use: "光明", note: "光明之印碎片 3 → 背包使用" },
      { room: "益血殿", go: "南" },
      { room: "聚鬼门", go: "东", kill: ["暗杀机关"], enter: ["密室楼梯三", "前往阴风室"], note: "阴风室" },
      { room: "腐尸殿", go: "东", kill: ["梦血鸳"] },
      { room: "断魂门", go: "南", kill: ["鬼幽兽"], enter: ["最后的大门", "前往修罗殿"], after: ["恶灵妖火"], note: "修罗殿" },
      { room: "赤魔殿", go: "西", kill: ["腐尸术士"] },
      { room: "水曲殿", go: "西", kill: ["战皇"] },
      { room: "冰瑶密室", kill: ["幽怨魔皇"], done: true, note: "打完点方向直到「回到广场」" }
    ]
  };

  /* 通灵峡谷：绝壁谷四图清怪后，依次清理三条支线终点，最后回封印大门收尾。 */
  var TONGLING = {
    id: "tongling",
    name: "通灵峡谷",
    note: "绝壁谷一至四全部清怪；御灵谷、炼魂谷、通灵峡路中途不打，只打各自终点；最后封印大门打完后持续移动直到回到广场",
    steps: [
      { room: "峡谷入口", go: "北", note: "副本入口" },
      { room: "绝壁谷一", go: "北", kill: "all", attack: "group", note: "四图清怪 1/4" },
      { room: "绝壁谷二", go: "北", kill: "all", attack: "group", note: "四图清怪 2/4" },
      { room: "绝壁谷三", go: "北", kill: "all", attack: "group", note: "四图清怪 3/4" },
      { room: "绝壁谷四", go: "北", kill: "all", attack: "group", note: "四图清怪 4/4，共十只" },
      { room: "封印大门", go: "北", note: "第一阶段完成，进入通灵大厅" },
      { room: "通灵大厅", go: "西", note: "御灵谷入口" },
      { room: "御灵谷一", go: "西" },
      { room: "御灵谷二", go: "西" },
      { room: "御灵谷三", go: "西" },
      { room: "御灵谷四", go: "西" },
      { room: "西实验室", go: "东", kill: "all", note: "御灵谷终点，只打这一只" },
      { room: "御灵谷四", go: "东" },
      { room: "御灵谷三", go: "东" },
      { room: "御灵谷二", go: "东" },
      { room: "御灵谷一", go: "东" },
      { room: "通灵大厅", go: "东", note: "炼魂谷入口" },
      { room: "炼魂谷一", go: "东" },
      { room: "炼魂谷二", go: "东" },
      { room: "炼魂谷三", go: "东" },
      { room: "炼魂谷四", go: "东" },
      { room: "东实验室", go: "西", kill: "all", note: "炼魂谷终点，只打这一只" },
      { room: "炼魂谷四", go: "西" },
      { room: "炼魂谷三", go: "西" },
      { room: "炼魂谷二", go: "西" },
      { room: "炼魂谷一", go: "西" },
      { room: "通灵大厅", go: "北", note: "通灵峡路入口" },
      { room: "通灵峡路一", go: "北" },
      { room: "通灵峡路二", go: "北" },
      { room: "通灵峡路三", go: "北" },
      { room: "通灵峡路四", go: "北" },
      { room: "通灵之塔", go: "南", kill: "all", note: "通灵峡路终点，只打这一只" },
      { room: "通灵峡路四", go: "南" },
      { room: "通灵峡路三", go: "南" },
      { room: "通灵峡路二", go: "南" },
      { room: "通灵峡路一", go: "南" },
      { room: "通灵大厅", go: "南", note: "返回封印大门" },
      { room: "封印大门", kill: ["通灵祭祀"], done: true, note: "最终怪；打完持续移动直到出现回到广场" }
    ]
  };
  /* 诸神之战前夕试练：一条单行路线，共 57 个房间。每间有「遇到」的怪，打完再走；
     第 31 步无禁之巅打完后出现传送门「法蒂海湾」（不是方向出口，直接点名字）；
     终点诸神之殿打完艾洛斯后点「离开副本」。
     拾取与普通挂机统一按挂机设置里的自动拾取/关键字/技能书/元素石规则。 */
  var ZHUSHEN = {
    id: "zhushen",
    name: "诸神之战前夕试练",
    /* 铁律：任何房间只要检测到怪就必须打完，不受步骤配置影响（漏怪会导致传送门/楼梯不出现） */
    alwaysKill: true,
    note: "单行路线：入口一路往东/南/西/北，第 31 步无禁之巅的传送门去法蒂海湾，终点诸神之殿；拾取按挂机设置",
    steps: [
      { kill: "all", go: "东", note: "入口" },
      { kill: "all", go: "东", note: "耳语海岸" },
      { kill: "all", go: "东", note: "索丽丹边缘" },
      { kill: "all", go: "南", note: "丧钟小道" },
      { kill: "all", go: "南", note: "噩梦谷" },
      { kill: "all", go: "南", note: "北流海岸" },
      { kill: "all", go: "南", note: "破旧渡口" },
      { kill: "all", go: "南", note: "安博丘陵" },
      { kill: "all", go: "南", note: "灰烬庄园" },
      { kill: "all", go: "南", note: "南流海岸" },
      { kill: "all", go: "南", note: "加仑鬼屋" },
      { kill: "all", go: "南", note: "南部海岸" },
      { kill: "all", go: "西", note: "南伐木场" },
      { kill: "all", go: "西", note: "哭泣之洞" },
      { kill: "all", go: "西", note: "玛丁果园" },
      { kill: "all", go: "西", note: "破碎城堡" },
      { kill: "all", go: "北", note: "碧玉矿洞 · 德瑞克特" },
      { kill: "all", go: "北", note: "西部海岸 · 守墓人" },
      { kill: "all", go: "北", note: "霍尔城堡 · 玫瑰战士" },
      { kill: "all", go: "北", note: "冰封岗 · 祝福童子" },
      { kill: "all", go: "北", note: "毒雾峡谷 · 钱皮" },
      { kill: "all", go: "北", note: "巴尼农场 · 遗迹指引者" },
      { kill: "all", go: "北", note: "卡尔达若 · 诸神卫兵" },
      { kill: "all", go: "东", note: "亡灵壁垒 · 诸神长枪兵" },
      { kill: "all", go: "东", note: "祖尔祭坛 · 诛神骑士" },
      { kill: "all", go: "南", note: "望海崖 · 诛神束法者" },
      { kill: "all", go: "南", note: "避难谷地 · 诸神牧师" },
      { kill: "all", go: "南", note: "激流堡 · 诸神远弓手" },
      { kill: "all", go: "南", note: "索拉丁之城 · 诛神下士" },
      { kill: "all", go: "南", note: "萨尔大桥 · 诸神黑骑士" },
      { kill: "all", go: "法蒂海湾", note: "无禁之巅 · 诸神圣骑士（打完出现传送门「法蒂海湾」）" },
      { kill: "all", go: "南", note: "法蒂海湾 · 诸神使者" },
      { kill: "all", go: "南", note: "铁须之墓 · 诸神风法者" },
      { kill: "all", go: "南", note: "日落沼泽 · 诸神强弓手" },
      { kill: "all", go: "南", note: "巴丁海湾 · 单翼战士" },
      { kill: "all", go: "南", note: "龙吼大门 · 单翼弓手" },
      { kill: "all", go: "西", note: "冻石农场 · 单翼法师" },
      { kill: "all", go: "西", note: "寒脊小径 · 双翼战士" },
      { kill: "all", go: "北", note: "寒脊山谷 · 双翼弓手" },
      { kill: "all", go: "北", note: "铁环营地 · 双翼法师" },
      { kill: "all", go: "北", note: "南门哨岗 · 三翼战士" },
      { kill: "all", go: "北", note: "漫尘盆地 · 三翼弓手" },
      { kill: "all", go: "北", note: "痛苦堡垒 · 三翼法师" },
      { kill: "all", go: "北", note: "莫格挖掘场 · 四翼战士" },
      { kill: "all", go: "北", note: "柯什营地 · 四翼弓手" },
      { kill: "all", go: "东", note: "尘封峡谷 · 四翼法师" },
      { kill: "all", go: "东", note: "灰烬之海 · 五翼战士" },
      { kill: "all", go: "东", note: "雾气平原 · 五翼弓手" },
      { kill: "all", go: "东", note: "烈焰峰 · 五翼法师" },
      { kill: "all", go: "南", note: "摩根哨岗 · 六翼战士" },
      { kill: "all", go: "南", note: "博夫营地 · 六翼弓手" },
      { kill: "all", go: "南", note: "止水湖 · 六翼法师" },
      { kill: "all", go: "南", note: "水晶湖 · 神圣战士" },
      { kill: "all", go: "南", note: "迷雾谷 · 神圣弓手" },
      { kill: "all", go: "南", note: "守望堡 · 神圣法师" },
      { kill: "all", go: "南", note: "无尽之海 · 敬国公" },
      { kill: "all", done: true, note: "诸神之殿 · 艾洛斯 → 离开副本" }
    ]
  };

  var ALL = [MISHI, TONGLING, ZHUSHEN];

  function byId(id) {
    for (var i = 0; i < ALL.length; i++) if (ALL[i].id === id) return ALL[i];
    return ALL[0];
  }

  /* 把 step 展开成有序动作，引擎按顺序执行 */
  function actionsOf(step) {
    var out = [];
    if (!step) return out;
    if (step.kill) out.push({ type: "kill", value: step.kill });
    if (step.enter) out.push({ type: "enter", value: step.enter });
    if (step.after) out.push({ type: "kill", value: step.after });
    if (step.use) out.push({ type: "use", value: step.use });
    if (step.done) out.push({ type: "done" });
    return out;
  }

  /* 用房间名找步骤：命中返回下标，否则 -1。
     优先用内置流程的房间名（step.note / roomOf），内置没写才退回运行时记录 learned */
  function matchRoom(learned, room, dungeon) {
    if (!room) return -1;
    var hit = -1;
    var r = String(room);
    if (dungeon && dungeon.steps) {
      dungeon.steps.forEach(function (st, i) {
        var name = roomOf(st, i, null);
        if (name && (name === r || r.indexOf(name) >= 0 || String(name).indexOf(r) >= 0)) {
          if (i > hit) hit = i;
        }
      });
      if (hit >= 0) return hit;
    }
    if (!learned) return -1;
    Object.keys(learned).forEach(function (k) {
      var name = learned[k];
      if (name && (name === r || r.indexOf(name) >= 0 || String(name).indexOf(r) >= 0)) {
        var idx = Number(k);
        if (isFinite(idx) && idx > hit) hit = idx;
      }
    });
    return hit;
  }

  function isDir(s) { return DIRS.indexOf(s) >= 0; }

  /* 每一步的房间名：以内置流程为准（step.room / note），没有内置才退回运行时记录 */
  function roomOf(step, index, learned) {
    if (step && step.room) return step.room;
    var note = (step && step.note) || "";
    if (note) {
      var cut = note.indexOf(" · ");
      if (cut > 0) return note.slice(0, cut);
      if (note.length <= 8 && !/[→;；\s]/.test(note)) return note;
    }
    if (learned && learned[String(index)]) return learned[String(index)];
    return "";
  }

  return { ALL: ALL, byId: byId, actionsOf: actionsOf, matchRoom: matchRoom, isDir: isDir, DIRS: DIRS, roomOf: roomOf };
});
