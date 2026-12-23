/* 地狱之门屏幕文本解析器：浏览器（window.DYParse）与 node:test 共用 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DYParse = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* 真实界面里两种说法都存在：你站在「X」 / 你来到「X」 */
  var RE_ROOM = /你(?:站|来|走)(?:到)?在?「(.+?)」/;
  var RE_PANEL = /^「(.+?)」$/;
  var RE_SELF_HP = /^\[己\]命(\d+)\/(\d+)$/;
  var RE_SELF_MP = /^魔(\d+)\/(\d+)$/;
  var RE_ENEMY = /^\[(.+?)\]命(\d+)\/(\d+)$/;
  var RE_PREP = /^准备【(.+?)】$/;
  var RE_LEVEL = /^等级:(\d+)$/;
  var RE_EXP = /^经验:(\d+)$/;
  var RE_GOLD = /^金币:(\d+)$/;
  var RE_HP = /^生命:(\d+)\/(\d+)$/;
  var RE_MP = /^魔力:(\d+)\/(\d+)$/;
  var RE_COUNT = /^[×xX](\d+)$/;
  var EXIT_WORDS = ["北", "东北", "东", "东南", "南", "西南", "西", "西北", "上", "下"];

  function firstIndex(lines, word, from) {
    for (var i = from || 0; i < lines.length; i++) if (lines[i] === word) return i;
    return -1;
  }

  function parseLines(input, touches) {
    var lines = [];
    if (Array.isArray(input)) {
      for (var i = 0; i < input.length; i++) {
        if (input[i] === null || input[i] === undefined) continue;
        lines.push(String(input[i]));
      }
    }
    var touchSet = null;
    if (Array.isArray(touches)) {
      touchSet = new Set();
      for (var j = 0; j < touches.length; j++) touchSet.add(String(touches[j]));
    }
    function clickable(text) {
      return !touchSet || touchSet.has(text);
    }

    var out = {
      room: null,
      panel: null,
      battle: {
        selfHp: null, selfMaxHp: null, selfMp: null, selfMaxMp: null,
        enemyName: null, enemyHp: null, enemyMaxHp: null, prepared: null
      },
      stats: { level: null, exp: null, gold: null, hp: null, hpMax: null, mp: null, mpMax: null },
      drops: [],
      dropMore: false,
      fullKind: null,
      monsters: [],
      players: [],
      exits: [],
      labels: touchSet ? Array.from(touchSet) : [],
      lines: lines,
      modal: null,
      sessionLost: false
    };

    var flags = { safety: false, bagFull: false, pickup: false, vip: false, notMine: false };
    var m;
    for (var k = lines.length - 1; k >= 0; k--) {
      m = RE_ROOM.exec(lines[k]);
      if (m) { out.room = m[1]; break; }
    }
    for (var k2 = lines.length - 1; k2 >= 0; k2--) {
      m = RE_PANEL.exec(lines[k2]);
      if (m) { out.panel = m[1]; break; }
    }

    for (var a = 0; a < lines.length; a++) {
      var line = lines[a];
      if ((m = RE_SELF_HP.exec(line))) {
        out.battle.selfHp = Number(m[1]); out.battle.selfMaxHp = Number(m[2]);
      } else if ((m = RE_SELF_MP.exec(line))) {
        /* 宠物行也有「魔x/y」，自己的在最前，取第一个 */
        if (out.battle.selfMp === null) { out.battle.selfMp = Number(m[1]); out.battle.selfMaxMp = Number(m[2]); }
      } else if ((m = RE_ENEMY.exec(line))) {
        if (m[1] !== "己" && m[1] !== "宠") {
          out.battle.enemyName = m[1];
          out.battle.enemyHp = Number(m[2]);
          out.battle.enemyMaxHp = Number(m[3]);
        }
      } else if ((m = RE_PREP.exec(line))) {
        out.battle.prepared = m[1];
      }

      if ((m = RE_LEVEL.exec(line))) out.stats.level = Number(m[1]);
      else if ((m = RE_EXP.exec(line))) out.stats.exp = Number(m[1]);
      else if ((m = RE_GOLD.exec(line))) out.stats.gold = Number(m[1]);
      else if ((m = RE_HP.exec(line))) { out.stats.hp = Number(m[1]); out.stats.hpMax = Number(m[2]); }
      else if ((m = RE_MP.exec(line))) { out.stats.mp = Number(m[1]); out.stats.mpMax = Number(m[2]); }

      /* 弹层按优先级判定，不依赖行顺序：捡取面板里可能同时出现「药囊已满」 */
      if (line.indexOf("【安全提示】") >= 0) flags.safety = true;
      if (line.indexOf("药囊已满") >= 0 || line.indexOf("药囊容量不足") >= 0) { flags.bagFull = true; out.fullKind = "potion"; }
      /* 物品栏/物品箱/背包满：拾取失败提示（和药囊是不同容器） */
      if (!flags.bagFull && /(物品栏|物品箱|背包|包裹|行囊)/.test(line) &&
          /(已满|满了|已经满|满格|空间不足|容量不足|无法放入|放不下|无法拾取|没有位置|装不下)/.test(line)) {
        flags.bagFull = true; out.fullKind = "item";
      }
      if (line.indexOf("捡取物品") >= 0) flags.pickup = true;
      if (line.indexOf("本区挂机系统只对VIP会员开放") >= 0) flags.vip = true;
      if (line.indexOf("这不是你打落的物品") >= 0) flags.notMine = true;
      /* 注意：「重新登陆」是角色选择页的按钮，不代表掉线 */
      if (!out.sessionLost && (line.indexOf("连接已断开") >= 0 || line.indexOf("与服务器断开") >= 0)) {
        out.sessionLost = true;
      }
    }

    var meet = -1;
    for (var mk = 0; mk < lines.length; mk++) {
      if (lines[mk] === "遇到" || lines[mk] === "遇见") { meet = mk; break; }
    }
    var found = firstIndex(lines, "发现", 0);
    var view = firstIndex(lines, "察看", 0);

    if (meet >= 0) {
      var mEnd = lines.length;
      if (found > meet) mEnd = Math.min(mEnd, found);
      if (view > meet) mEnd = Math.min(mEnd, view);
      var entries = [];
      for (var b = meet + 1; b < mEnd; b++) {
        var t = lines[b];
        if (!t) continue;
        var cm = RE_COUNT.exec(t);
        if (cm) {
          if (entries.length) {
            entries[entries.length - 1].count = Number(cm[1]);
            entries[entries.length - 1].counted = true;
          }
          continue;
        }
        if (!clickable(t)) continue;
        entries.push({ name: t, count: 1, counted: false });
      }
      /* 「×N」才是怪；没带数量的名字是同一个房间里的其它玩家，点了会进玩家面板 */
      var anyCounted = false;
      for (var e2 = 0; e2 < entries.length; e2++) if (entries[e2].counted) anyCounted = true;
      for (var e3 = 0; e3 < entries.length; e3++) {
        var it = entries[e3];
        if (anyCounted && !it.counted) out.players.push(it.name);
        else out.monsters.push({ name: it.name, count: it.count });
      }
    }

    if (found >= 0) {
      var dEnd = lines.length;
      if (view > found) dEnd = view;
      for (var c = found + 1; c < dEnd; c++) {
        var dt = lines[c];
        if (!dt || RE_COUNT.test(dt)) continue;
        if (!clickable(dt)) continue;
        /* 「等物」是「……等物品」的占位词；「更多」要单独点开，都不是物品 */
        if (dt === "等物" || dt === "等") continue;
        if (dt === "更多") { out.dropMore = true; continue; }
        out.drops.push(dt);
      }
    }

    /* 出口：任意位置的 (方向, 房间名) 成对；可点文本通常是房间名 */
    for (var w = 0; w + 1 < lines.length; w++) {
      var dir = lines[w];
      var dest = lines[w + 1];
      if (EXIT_WORDS.indexOf(dir) < 0) continue;
      if (!dest || EXIT_WORDS.indexOf(dest) >= 0) continue;
      if (dest.length > 12) continue;
      out.exits.push({ dir: dir, room: dest, label: clickable(dest) ? dest : clickable(dir) ? dir : dest });
    }

    if (flags.safety) out.modal = "safety";
    else if (flags.bagFull) out.modal = "bagFull";
    else if (flags.pickup) out.modal = "pickup";
    else if (flags.vip) out.modal = "vip";
    else if (flags.notMine) out.modal = "notMine";

    return out;
  }

  return { parseLines: parseLines };
});
