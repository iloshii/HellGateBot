/* 地狱之门页面内机器人：状态采集、点击、挂机循环、规则、浮层 */
(function () {
  "use strict";
  if (window.__DYBOT_STARTED) return;
  window.__DYBOT_STARTED = true;

  var META = window.__DYBOT || {};
  var ACCT = META.acct || "unknown";
  var LABEL = META.label || ACCT;

  var DEFAULT_SETTINGS = {
    loopTickMs: 800,
    monitorTickMs: 3000,
    statePostMs: 2000,
    controlPollMs: 3000,
    logFlushMs: 3000,
    overlayUpdateMs: 3000,
    minActionMs: 250,
    jitterMs: 150,
    maxActionsPerMin: 120,
    unknownTimeoutMs: 10000,
    coordMode: "auto",
    logClicks: true
  };
  var DEFAULT_FARM = {
    enabled: true,
    fight: true,
    attackMode: "group",
    skipElite: true,
    pickup: true,
    pickupNames: [],
    pickupBooks: true,
    pickupGems: true,
    potions: { hp: { enabled: true, pct: 35 }, mp: { enabled: true, pct: 20 } },
    skills: { auto: false, default: "", map: [] },
    route: [],
    routeMode: "stay",
    dismiss: ["下次再说", "返回游戏", "返回房间", "确定", "返回"],
    blocked: [],
    dungeon: { enabled: false, id: "mishi", startStep: -1, learned: {}, keywords: {}, repeat: false, repeatCount: 1 }
  };

  var settings = Object.assign({}, DEFAULT_SETTINGS);
  var farm = Object.assign({}, DEFAULT_FARM);
  var rules = [];
  var version = 0;
  var run = false;          // 收到服务端控制前只监控
  var localPause = false;   // 机器人自身暂停（未知状态/卡死/VIP/规则 stop）
  var pauseEpoch = 0;
  var resumeVersion = 0;
  var pollingControl = false;
  var changingControl = false;
  var controlEpoch = 0;
  var halted = false;
  var busy = false;
  var busySince = 0;
  var tickEpoch = 0;
  var lastState = null;
  var lastBotHeartbeat = 0;
  var lastPostAt = 0;
  var logQueue = [];
  var ruleState = {}; /* 规则下标 -> { last, once, sig }：按页面去重 */
  var lastActionAt = 0;
  var actionTimes = [];
  var potionBlockUntil = 0;   // 药囊已满只挡药品，其它类型照捡
  var dropSkip = {};          // 单个物品名 -> 解禁时间（满了/非本人掉落）
  var lastDropLabel = null;
  var pickedLog = [];
  var pickedCounts = {};
  var lastPickAt = 0;
  var lastPickName = "";
  var monsterBlocked = {};
  var lastMonsterLabel = null;
  var routeIdx = 0;
  var routeFail = 0;
  var unknownSince = 0;
  var lastReloadAt = 0;
  var lastHealAt = 0;
  var lastCheckAt = 0;
  var enabledNotice = true;
  var currentSkill = null;   // 已知的人物默认技能
  var wantSkill = null;      // 待切换到的技能
  var lastSwitchAt = 0;
  var skillMiss = {};        // 技能名 -> 到期时间：面板里找不到的切换目标，短时间内不再反复尝试
  var dungeonRestartStartStep = -1;
  var overlay = null;
  var overlayEls = {};
  var coordModeMemo = null;
  /* 战斗界面的血蓝条只在战斗时可见，保留最近一次读数用于监控展示 */
  var knownStats = { level: null, exp: null, gold: null, hp: null, hpMax: null, mp: null, mpMax: null };
  var knownRoom = null;
  var lastRoom = null;
  var seenEvents = {};
  var startedAt = Date.now();

  function touchHeartbeat() {
    lastBotHeartbeat = Date.now();
  }
  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(function () {
        touchHeartbeat();
        r();
      }, Math.max(0, ms | 0));
    });
  }
  function waitWhileRunning(ms, epoch) {
    return waitFor(function () { return pauseEpoch !== epoch || !active(); }, ms);
  }
  function num(v, d) {
    var n = Number(v);
    return isFinite(n) ? n : d;
  }
  function active() {
    return run && !localPause;
  }

  function finishTick() {
    busy = false;
    busySince = 0;
  }
  function canClick(opts) {
    return !halted && active() && (!busy || tickEpoch === pauseEpoch) &&
      (farm.enabled !== false || (opts && opts.login));
  }
  function pauseLocally() {
    if (!localPause) pauseEpoch++;
    localPause = true;
  }
  function resumeLocally() {
    localPause = false;
    unknownSince = 0;
  }
  function stage() {
    try {
      return window.egret && egret.MainContext && egret.MainContext.instance && egret.MainContext.instance.stage;
    } catch (e) {
      return null;
    }
  }
  function stageReady(st) {
    if (!st || num(st.stageWidth, 0) <= 0 || num(st.stageHeight, 0) <= 0) return false;
    var cv = canvasEl();
    if (!cv) return false;
    try {
      var r = cv.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (e) {
      return false;
    }
  }
  function log(level, msg) {
    logQueue.push({ level: level, msg: String(msg) });
    if (logQueue.length > 200) logQueue.splice(0, logQueue.length - 200);
    pushOverlayLog(level, msg);
  }
  function api(path, opts) {
    opts = opts || {};
    /* 安卓：经原生桥转给仪表盘里的 hub，不走 HTTP */
    if (window.DyBotHost && typeof window.DyBotHost.api === "function") {
      return window.DyBotHost.api(ACCT, path, opts);
    }
    var init = { method: opts.method || "GET", cache: "no-store", headers: {} };
    if (opts.body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return fetch(path, init).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }

  /* ---------------- 文本采集 ---------------- */
  function collectTexts() {
    var st = stage();
    var out = [];
    if (!stageReady(st)) return out;
    walk(st, 0, out);
    out.sort(function (a, b) { return a.gy - b.gy || a.gx - b.gx; });
    return out;
  }
  function walk(node, depth, out) {
    if (!node || depth > 10) return;
    if (node.visible === false || node.alpha === 0) return;
    var kids = node.$children;
    if (kids && kids.length) {
      for (var i = 0; i < kids.length; i++) walk(kids[i], depth + 1, out);
    } else if (typeof node.numChildren === "number" && node.numChildren > 0) {
      for (var j = 0; j < node.numChildren; j++) walk(node.getChildAt(j), depth + 1, out);
    }
    var raw = node.text;
    if (typeof raw !== "string" || !raw) return;
    var text = raw.replace(/\s+/g, " ").trim();
    if (!text) return;
    var p;
    try {
      p = node.localToGlobal(0, 0);
    } catch (e) {
      return;
    }
    out.push({
      obj: node,
      text: text,
      touch: node.touchEnabled === true || node.$touchEnabled === true,
      gx: p.x,
      gy: p.y,
      w: num(node.width, 0),
      h: num(node.height, 0)
    });
  }

  /* ---------------- 状态 ---------------- */
  function buildState(texts) {
    texts = texts || collectTexts();
    var lines = [];
    var touches = [];
    for (var i = 0; i < texts.length; i++) {
      lines.push(texts[i].text);
      if (texts[i].touch) touches.push(texts[i].text);
    }
    var parsed = window.DYParse.parseLines(lines, touches);
    parsed.labels = touches;
    var b = parsed.battle;
    var ps = parsed.stats;
    if (ps.hp !== null && ps.hpMax) {
      knownStats.hp = ps.hp;
      knownStats.hpMax = ps.hpMax;
    } else if (b.selfHp !== null && b.selfMaxHp) {
      knownStats.hp = b.selfHp;
      knownStats.hpMax = b.selfMaxHp;
    }
    if (ps.mp !== null && ps.mpMax) {
      knownStats.mp = ps.mp;
      knownStats.mpMax = ps.mpMax;
    } else if (b.selfMp !== null && b.selfMaxMp) {
      knownStats.mp = b.selfMp;
      knownStats.mpMax = b.selfMaxMp;
    }
    if (parsed.room) knownRoom = parsed.room;
    if (ps.level !== null) knownStats.level = ps.level;
    if (ps.exp !== null) knownStats.exp = ps.exp;
    if (ps.gold !== null) knownStats.gold = ps.gold;
    for (var sk in knownStats) {
      if (ps[sk] === null || ps[sk] === undefined) ps[sk] = knownStats[sk];
    }
    parsed.origin = location.origin;
    parsed.run = active();
    parsed.acct = ACCT;
    parsed.ts = Date.now();
    parsed.version = version;
    parsed.skill = currentSkill;
    parsed.pickups = pickedLog.slice(-100);
    parsed.pickupCounts = pickedCounts;
    var route = Array.isArray(farm.route) ? farm.route.filter(Boolean) : [];
    parsed.routeIndex = route.length ? Math.min(routeIdx, route.length) : 0;
    parsed.routeTotal = route.length;
    parsed.routeMode = farm.routeMode || "stay";
    parsed.runtimeMs = Math.max(0, Date.now() - startedAt);
    if (dungeonOn()) {
      var DD = dgScript();
      parsed.dungeonRun = dg.run || 1;
      parsed.dungeonRuns = dungeonTotalRuns();
      parsed.dungeonStep = dg.step;
      parsed.dungeonSteps = DD ? DD.steps.length : 0;
      parsed.dungeonName = DD ? DD.name : "";
    }
    return parsed;
  }
  /* 击杀/拾取/金币等一次性事件：同一行文本只记一次（不记录经验获取） */
  function logScreenEvents(st) {
    var re = /你杀死了(.+?)!|拾取了(.+?)!|获得(\d+)个金币!/;
    for (var i = 0; i < st.lines.length; i++) {
      var line = st.lines[i];
      if (!re.test(line)) continue;
      var now = Date.now();
      if (seenEvents[line] && now - seenEvents[line] < 120000) continue;
      seenEvents[line] = now;
      log("info", line);
    }
  }

  function signature(st) {
    st = st || lastState;
    if (!st) return "";
    return st.lines.join("\u0001");
  }
  function shortHash(s) {
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h * 16777619) >>> 0;
    }
    return h.toString(16);
  }

  /* ---------------- 上报 ---------------- */
  function postState(st) {
    var now = Date.now();
    if (now - lastPostAt < num(settings.statePostMs, 2000)) return;
    lastPostAt = now;
    api("/api/state", { method: "POST", body: st }).catch(function () {});
  }
  function flushLogs() {
    if (!logQueue.length) return;
    var batch = logQueue.splice(0, logQueue.length);
    api("/api/log", { method: "POST", body: batch }).catch(function () {});
  }

  /* ---------------- 配置 ---------------- */
  function loadConfig() {
    return api("/api/config")
      .then(function (r) {
        var eff = (r && r.effective) || {};
        farm = mergeFarm(DEFAULT_FARM, eff.farm || {});
        rules = Array.isArray(eff.rules) ? eff.rules : [];
        ruleState = {}; /* 规则集合变了，重新按页面判定 */
        settings = Object.assign({}, DEFAULT_SETTINGS, eff.settings || {});
        version = num(r.version, version);
        skillMiss = {}; /* 配置更新后允许重新尝试切换技能 */
        log("info", "配置已加载 v" + version + " 规则" + rules.length + "条");
        if (!coordModeMemo) coordModeMemo = settings.coordMode || "auto";
      })
      .catch(function () {});
  }
  function restoreDungeonStartStep() {
    if (!farm.dungeon) return Promise.resolve();
    var step = num(farm.dungeon.startStep, -1);
    if (step === dungeonRestartStartStep) return Promise.resolve();
    farm.dungeon.startStep = dungeonRestartStartStep;
    return api("/api/accounts/" + encodeURIComponent(ACCT) + "/config", {
      method: "PUT",
      body: { farm: { dungeon: { startStep: dungeonRestartStartStep } } }
    }).then(function (r) {
      var eff = r && r.effective;
      if (eff && eff.farm) farm = mergeFarm(farm, eff.farm);
      log("info", "副本下一次进入已恢复起始房间配置");
    }).catch(function (e) {
      log("warn", "恢复副本起始房间失败：" + e.message);
    });
  }
  function mergeFarm(base, patch) {
    var out = Object.assign({}, base);
    Object.keys(patch || {}).forEach(function (k) {
      var v = patch[k];
      if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
        out[k] = Object.assign({}, out[k], v);
      } else {
        out[k] = v;
      }
    });
    return out;
  }

  /* ---------------- 动作闸门 ---------------- */
  function gate() {
    var epoch = pauseEpoch;
    var now = Date.now();
    var wait = 0;
    var minA = num(settings.minActionMs, 250);
    var jit = num(settings.jitterMs, 150);
    var need = minA + Math.random() * jit;
    var dt = now - lastActionAt;
    if (dt < need) wait = need - dt;
    actionTimes = actionTimes.filter(function (t) { return now - t < 60000; });
    var cap = num(settings.maxActionsPerMin, 120);
    if (actionTimes.length >= cap) {
      wait = Math.max(wait, 60000 - (now - actionTimes[0]));
    }
    return (wait > 100 ? waitWhileRunning(wait, epoch) : sleep(wait)).then(function () {
      if (epoch !== pauseEpoch || !active()) return false;
      lastActionAt = Date.now();
      actionTimes.push(lastActionAt);
      return true;
    });
  }

  /* ---------------- 坐标 ---------------- */
  function canvasEl() {
    var list = document.querySelectorAll("canvas");
    var best = null;
    for (var i = 0; i < list.length; i++) {
      var r = list[i].getBoundingClientRect();
      if (!best) { best = { el: list[i], area: r.width * r.height }; continue; }
      if (r.width * r.height > best.area) best = { el: list[i], area: r.width * r.height };
    }
    return best ? best.el : null;
  }
  function hasScrollerAncestor(obj) {
    var node = obj;
    while (node) {
      if (node.scrollRect) return true;
      node = node.parent;
    }
    return false;
  }
  function scrollShift(obj) {
    var dx = 0;
    var dy = 0;
    var node = obj;
    while (node) {
      var sr = node.scrollRect;
      if (sr) {
        var m = node.$getConcatenatedMatrix ? node.$getConcatenatedMatrix() : null;
        var a = m ? num(m.a, 1) : 1;
        var d = m ? num(m.d, 1) : 1;
        dx -= num(sr.x, 0) * a;
        dy -= num(sr.y, 0) * d;
      }
      node = node.parent;
    }
    return { dx: dx, dy: dy };
  }
  /* 画布内两种候选点：render=含 scrollRect 视觉修正，local=localToGlobal 原值 */
  function pointsFor(t) {
    var local = { x: t.gx + t.w / 2, y: t.gy + t.h / 2 };
    var sh = scrollShift(t.obj);
    return {
      local: local,
      render: { x: local.x + sh.dx, y: local.y + sh.dy }
    };
  }
  function pickMode() {
    var m = coordModeMemo || settings.coordMode || "auto";
    return m === "render" || m === "local" ? m : "auto";
  }
  function isMobileTouch() {
    try {
      var cap = window.egret && window.egret.Capabilities;
      if (cap) {
        if (typeof cap.isMobile === "boolean") return cap.isMobile;
        if (typeof cap.$isMobile === "boolean") return cap.$isMobile;
      }
    } catch (e) {}
    var ua = typeof navigator !== "undefined" && navigator.userAgent ? String(navigator.userAgent).toLowerCase() : "";
    return ua.indexOf("android") >= 0 || ua.indexOf("mobile") >= 0;
  }
  function makeTouch(cv, cx, cy) {
    var ox = (typeof window.pageXOffset === "number" && window.pageXOffset) || 0;
    var oy = (typeof window.pageYOffset === "number" && window.pageYOffset) || 0;
    var init = {
      identifier: 1,
      target: cv,
      clientX: cx,
      clientY: cy,
      pageX: cx + ox,
      pageY: cy + oy,
      screenX: cx,
      screenY: cy,
      radiusX: 1,
      radiusY: 1,
      rotationAngle: 0,
      force: 1
    };
    if (typeof Touch === "function") {
      try { return new Touch(init); } catch (e) {}
    }
    return init;
  }
  /* 移动端 Egret 只监听 touchstart/touchend（不注册鼠标监听），合成鼠标事件无效 */
  function dispatchTap(cv, cx, cy) {
    var touch = makeTouch(cv, cx, cy);
    function fire(type, active) {
      var list = active ? [touch] : [];
      var ev = null;
      if (typeof TouchEvent === "function") {
        try {
          ev = new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            touches: list,
            targetTouches: list,
            changedTouches: [touch]
          });
        } catch (e) { ev = null; }
      }
      if (!ev) {
        ev = document.createEvent("Event");
        ev.initEvent(type, true, true);
        ev.touches = list;
        ev.targetTouches = list;
        ev.changedTouches = [touch];
      }
      cv.dispatchEvent(ev);
    }
    fire("touchstart", true);
    fire("touchend", false);
  }
  function dispatchClick(stageX, stageY) {
    var cv = canvasEl();
    var st = stage();
    if (!cv || !st) return false;
    var r = cv.getBoundingClientRect();
    var sw = st.stageWidth || 1;
    var shh = st.stageHeight || 1;
    var sx = r.width / sw;
    var sy = r.height / shh;
    var cx;
    var cy;
    if (st.scaleMode === "showAll" || !st.scaleMode) {
      var k = Math.min(sx, sy);
      cx = r.left + (r.width - sw * k) / 2 + stageX * k;
      cy = r.top + (r.height - shh * k) / 2 + stageY * k;
    } else {
      cx = r.left + stageX * sx;
      cy = r.top + stageY * sy;
    }
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return false;
    if (isMobileTouch()) {
      dispatchTap(cv, cx, cy);
      return true;
    }
    var types = ["mouseover", "mousemove", "mousedown", "mouseup"];
    for (var i = 0; i < types.length; i++) {
      var type = types[i];
      cv.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: cx,
          clientY: cy,
          button: 0,
          buttons: type === "mousedown" ? 1 : 0
        })
      );
    }
    return true;
  }
  function findScroller(obj) {
    var node = obj;
    while (node) {
      if (node.viewport && typeof node.viewport.scrollV === "number") return node;
      if (node.parent && node.parent.viewport && typeof node.parent.viewport.scrollV === "number") return node.parent;
      node = node.parent;
    }
    return null;
  }

  /* 用 egret 自己的命中测试确认点位确实落在目标上，避免误点其它按钮 */
  function hitMatches(t, x, y) {
    var st = stage();
    if (!st || typeof st.$hitTest !== "function") return true;
    var hit = null;
    try {
      hit = st.$hitTest(x, y);
    } catch (e) {
      return true;
    }
    if (!hit) return false;
    var node = hit;
    while (node) {
      if (node === t.obj) return true;
      node = node.parent;
    }
    node = t.obj;
    while (node) {
      if (node === hit) return true;
      node = node.parent;
    }
    return false;
  }

  function matchLabel(text, label, contains) {
    if (!label) return false;
    if (contains) return text.indexOf(label) >= 0;
    return text === label || text === "【" + label + "】" || text === "[" + label + "]";
  }

  function isBlocked(label, opts) {
    if (opts && opts.pickup) return false;
    if (!label) return false;
    var list = (farm && farm.blocked) || [];
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      if (!b) continue;
      if (label === b || label.indexOf(b) >= 0) return true;
    }
    return false;
  }

  /* 在可点文本中定位 → 需要时滚动 → 派发合成事件 */
  function revealAndClick(label, opts) {
    opts = opts || {};
    if (!canClick(opts)) return Promise.resolve(false);
    var st = stage();
    if (!stageReady(st)) return Promise.resolve(false);
    var texts = collectTexts();
    var cands = [];
    for (var i = 0; i < texts.length; i++) {
      if (texts[i].touch && matchLabel(texts[i].text, label, opts.contains)) cands.push(texts[i]);
    }
    if (!cands.length) return Promise.resolve(false);
    var t;
    if (typeof opts.y === "number") {
      var bestD = 1e9;
      t = cands[0];
      for (var ci0 = 0; ci0 < cands.length; ci0++) {
        var d0 = Math.abs(cands[ci0].gy - opts.y);
        if (d0 < bestD) { bestD = d0; t = cands[ci0]; }
      }
    } else {
      t = cands[Math.min(num(opts.index, 0), cands.length - 1)];
    }
    if (isBlocked(t.text, opts)) {
      log("warn", "已阻止点击: " + t.text);
      return Promise.resolve(false);
    }
    st = stage();
    if (!stageReady(st)) return Promise.resolve(false);
    var sh = st.stageHeight;
    var mode = pickMode();

    function tryScroll(budget) {
      var pts = pointsFor(t);
      var localVisible = pts.local.y >= 40 && pts.local.y <= sh - 40;
      var renderVisible = pts.render.y >= 40 && pts.render.y <= sh - 40;
      if (localVisible || renderVisible) return true;
      var gy = mode === "render" ? pts.render.y : pts.local.y;
      if (budget <= 0) return false;
      var sp = findScroller(t.obj);
      if (!sp) return false;
      var vp = sp.viewport || sp;
      var delta = gy - sh / 2;
      vp.scrollV = Math.max(0, num(vp.scrollV, 0) + delta);
      if (vp.validateNow) vp.validateNow();
      if (sp.validateNow) sp.validateNow();
      try {
        var p = t.obj.localToGlobal(0, 0);
        t.gx = p.x;
        t.gy = p.y;
      } catch (e) {}
      return tryScroll(budget - 1);
    }
    if (!opts.noScroll) tryScroll(3);

    var before = signature();
    var pts2 = pointsFor(t);
    var primary = mode === "render" ? pts2.render : pts2.local;
    var alt = mode === "render" ? pts2.local : pts2.render;
    var cands2 = [primary];
    if (Math.abs(alt.x - primary.x) >= 2 || Math.abs(alt.y - primary.y) >= 2) cands2.push(alt);

    var chosen = null;
    for (var ci = 0; ci < cands2.length; ci++) {
      if (hitMatches(t, cands2[ci].x, cands2[ci].y)) {
        chosen = { pt: cands2[ci], idx: ci };
        break;
      }
    }
    if (!chosen) {
      log("warn", "点位未命中目标: " + label + " @" + Math.round(primary.x) + "," + Math.round(primary.y) + " stage=" + (st ? st.stageWidth + "x" + st.stageHeight : "?"));
      stuckCheck(label, false);
      return Promise.resolve(false);
    }
    if (chosen.idx === 1) {
      coordModeMemo = mode === "render" ? "local" : "render";
      log("info", "坐标校正生效: " + coordModeMemo);
    }

    var sent = dispatchClick(chosen.pt.x, chosen.pt.y);
    if (!sent) {
      log("warn", "点击点在画布外: " + label + " @" + Math.round(chosen.pt.x) + "," + Math.round(chosen.pt.y));
    }
    return sleep(140).then(function () {
      var after = buildState();
      var changed = signature(after) !== before;
      if (changed) lastState = after;
      if (canClick(opts)) stuckCheck(label, changed);
      return sent;
    });
  }

  function clickLabel(label, opts) {
    if (isBlocked(label, opts)) {
      log("warn", "已阻止点击: " + label);
      return Promise.resolve(false);
    }
    if (!canClick(opts)) return Promise.resolve(false);
    return gate().then(function (allowed) {
      if (!allowed || !canClick(opts)) return false;
      if (settings.logClicks !== false && !(opts && opts.silentLog)) log("info", "点击 " + label);
      return revealAndClick(label, opts);
    });
  }
  /* 从最新屏幕文本里挑第一个存在的标签并点它（避免用上一 tick 的旧状态） */
  function clickFirst(labels) {
    var texts = collectTexts();
    for (var i = 0; i < labels.length; i++) {
      var l = labels[i];
      for (var j = 0; j < texts.length; j++) {
        if (!texts[j].touch) continue;
        if (texts[j].text === l || texts[j].text.indexOf(l) === 0) return clickLabel(texts[j].text);
      }
    }
    return Promise.resolve(false);
  }

  function clickAny(labels) {
    for (var i = 0; i < labels.length; i++) {
      if (findTouch(labels[i])) return clickLabel(labels[i]);
    }
    return Promise.resolve(false);
  }
  function findTouch(label, contains) {
    var texts = collectTexts();
    for (var i = 0; i < texts.length; i++) {
      if (texts[i].touch && matchLabel(texts[i].text, label, contains)) return texts[i];
    }
    return null;
  }
  function hasLabel(label, contains) {
    if (!lastState) return false;
    var list = lastState.labels || [];
    for (var i = 0; i < list.length; i++) {
      if (contains ? list[i].indexOf(label) >= 0 : list[i] === label) return true;
    }
    return false;
  }
  function hasLine(sub) {
    if (!lastState) return false;
    var lines = lastState.lines || [];
    for (var i = 0; i < lines.length; i++) if (lines[i].indexOf(sub) >= 0) return true;
    return false;
  }
  function waitFor(fn, timeout, interval) {
    timeout = num(timeout, 3000);
    interval = num(interval, 100);
    var start = Date.now();
    return new Promise(function (resolve) {
      (function loop() {
        touchHeartbeat();
        var v;
        try {
          v = fn();
        } catch (e) {
          v = false;
        }
        if (v) return resolve(v);
        if (Date.now() - start >= timeout) return resolve(null);
        setTimeout(loop, interval);
      })();
    });
  }
  function waitForRoom(fromRoom, timeout) {
    return waitFor(function () {
      var st = buildState();
      lastState = st;
      return st.room && st.room !== fromRoom ? st : null;
    }, timeout);
  }

  /* ---------------- 规则引擎 ---------------- */
  function resolvePath(st, path) {
    var parts = String(path).split(".");
    var cur = st;
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }
  function tmpl(str, st) {
    return String(str).replace(/\{([a-zA-Z0-9_.]+)\}/g, function (_, p) {
      var v = resolvePath(st, p);
      if ((v === undefined || v === null) && p === "room") v = knownRoom;
      return v === undefined || v === null ? "" : String(v);
    });
  }
  function cmp(a, op, b) {
    switch (op) {
      case "<": return a < b;
      case "<=": return a <= b;
      case ">": return a > b;
      case ">=": return a >= b;
      case "==": return a === b || String(a) === String(b);
      case "!=": return !(a === b || String(a) === String(b));
      default: return false;
    }
  }
  function condOk(when, st) {
    when = when || {};
    var joined = st.lines.join("\n");
    var i;
    if (when.has) {
      for (i = 0; i < when.has.length; i++) if (joined.indexOf(when.has[i]) < 0) return false;
    }
    if (when.missing) {
      for (i = 0; i < when.missing.length; i++) if (joined.indexOf(when.missing[i]) >= 0) return false;
    }
    if (when.regex) {
      for (var k in when.regex) {
        var re;
        try {
          re = new RegExp(when.regex[k]);
        } catch (e) {
          return false;
        }
        if (!re.test(joined)) return false;
      }
    }
    if (when.state) {
      for (i = 0; i < when.state.length; i++) {
        var c = when.state[i] || {};
        var v = resolvePath(st, c.path);
        if (v === undefined || v === null) return false;
        if (!cmp(v, c.op, c.value)) return false;
      }
    }
    return true;
  }
  /* 每个页面（画面签名）先把所有命中规则按优先级各执行一遍，再让挂机动作执行 */
  function runRuleEngine(st) {
    if (!Array.isArray(rules) || !rules.length) return Promise.resolve(false);
    var sig = signature(st);
    var list = [];
    for (var i = 0; i < rules.length; i++) {
      if (rules[i] && rules[i].enabled !== false) list.push({ r: rules[i], i: i });
    }
    list.sort(function (a, b) { return num(b.r.priority, 0) - num(a.r.priority, 0); });
    var hits = [];
    for (var k = 0; k < list.length; k++) {
      var r = list[k].r;
      var x = ruleState[list[k].i] || (ruleState[list[k].i] = { last: 0, once: false, sig: "" });
      if (x.once) continue;
      var when = r.when || {};
      if (!condOk(when, st)) continue;
      if (x.sig === sig) continue; /* 同一页面只执行一次 */
      var gap = Math.max(num(when.everyMs, 0), num(r.cooldownMs, 0));
      if (gap > 0 && Date.now() - x.last < gap) continue;
      x.last = Date.now();
      x.sig = sig;
      if (when.once) x.once = true;
      hits.push(r);
    }
    if (!hits.length) return Promise.resolve(false);
    var chain = Promise.resolve();
    hits.forEach(function (r) {
      chain = chain.then(function () {
        if (!active()) return;
        return execActions(r, st);
      });
    });
    return chain.then(function () { return true; });
  }
  function execActions(r, st) {
    var acts = (r && r.then) || [];
    var chain = Promise.resolve();
    var epoch = pauseEpoch;
    var aborted = false;
    acts.forEach(function (act) {
      chain = chain.then(function () {
        if (!act || aborted || epoch !== pauseEpoch || !canClick()) return;
        if (act.click) {
          return clickLabel(tmpl(act.click, st), { index: act.index, contains: act.contains }).then(function (ok) {
            /* 点击没生效就中断本规则后续动作，避免写出假的成功日志 */
            if (!ok) aborted = true;
            return sleep(120);
          });
        }
        if (act.wait) return waitWhileRunning(Math.max(0, num(act.wait, 0)), epoch);
        if (act.log !== undefined) {
          log("info", tmpl(act.log, st));
          return;
        }
        if (act.stop) {
          pauseLocally();
          aborted = true;
          log("warn", "规则触发停止挂机");
        }
      });
    });
    return chain;
  }

  /* ---------------- 状态机 ---------------- */
  function classify(st) {
    if (st.modal) return "modal";
    if (st.battle.enemyName) return "battle";
    if (hasLine("[角色列表]")) return "target";
    if (st.room) return "room";
    if (st.panel) return "panel";
    if (hasLine("[技能魔法]") || hasLabel("配置")) return "panel";
    if (hasLabel("返回游戏") || hasLabel("返回房间") || hasLabel("返回场景") || hasLabel("返回上级") || hasLabel("返回")) return "panel";
    return "unknown";
  }

  function mpPct() {
    var b = lastState && lastState.battle;
    if (b && b.selfMp !== null && b.selfMaxMp) return (b.selfMp / b.selfMaxMp) * 100;
    var s = lastState && lastState.stats;
    if (s && s.mp !== null && s.mpMax) return (s.mp / s.mpMax) * 100;
    return null;
  }

  function hpPct() {
    var b = lastState && lastState.battle;
    if (b && b.selfHp !== null && b.selfMaxHp) return (b.selfHp / b.selfMaxHp) * 100;
    var s = lastState && lastState.stats;
    if (s && s.hp !== null && s.hpMax) return (s.hp / s.hpMax) * 100;
    return null;
  }

  /* 拾取记录只属于当前账号，脚本每次启动从空记录开始。 */
  function resetPicked() {
    pickedLog = [];
    pickedCounts = {};
    try {
      localStorage.removeItem("dybot.picked");
      localStorage.removeItem("dybot.picked." + encodeURIComponent(ACCT));
    } catch (e) { /* 存储不可用时保持内存空记录 */ }
  }
  function savePicked() {
    try {
      localStorage.setItem("dybot.picked." + encodeURIComponent(ACCT), JSON.stringify({ log: pickedLog.slice(-200), counts: pickedCounts }));
    } catch (e) { /* 配额满就算了 */ }
  }
  function recordPickup(name) {
    if (!name) return;
    var now = Date.now();
    if (name === lastPickName && now - lastPickAt < 3000) return; /* 同一件别记两次 */
    lastPickName = name;
    lastPickAt = now;
    pickedCounts[name] = (pickedCounts[name] || 0) + 1;
    pickedLog.push({ t: now, name: name });
    if (pickedLog.length > 200) pickedLog.splice(0, pickedLog.length - 200);
    savePicked();
  }

  /* 掉落挑选（普通挂机与副本统一规则）：
     - 关掉「自动拾取」= 所有物品都不捡（关键字也不捡）
     - 开启「自动拾取」后只捡：关键字(包含即拾取,最高优先级) > 技能书(开关) > 元素石(开关)
     - 技能书/元素石开关关掉时，只有命中关键字才会捡
     - 其它普通物品不捡
     - 副本模式额外叠加该副本自己的关键字（farm.dungeon.keywords[副本id]）：
       * pickup：和全局 pickupNames 叠加，同样按关键字规则匹配
       * skip：优先级最高，物品名包含任意 skip 关键字就直接不捡 */
  var GEM_RE = /红宝石|蓝宝石|水晶|绿宝石/;
  var POTION_RE = /药水|药丸|丹药|药囊|药膏/;
  /* 密室副本必需材料（光明/黑暗碎片）：不受拾取开关与关键字限制 */
  var MISHI_MUST_RE = /光明(?:之印)?碎片|黑暗(?:中的指引)?碎片|光明之印|黑暗中的指引/;
  var bagFullLoggedAt = 0;
  var lastMoreRoom = "";
  var lastMoreAt = 0;
  function dgKeywords() {
    var out = { pickup: [], skip: [] };
    var d = farm.dungeon;
    if (!d || !d.enabled) return out;
    var all = d.keywords && typeof d.keywords === "object" ? d.keywords : {};
    var one = all[d.id] || {};
    var i, v;
    var lists = [["pickup", one.pickup], ["skip", one.skip]];
    for (i = 0; i < lists.length; i++) {
      var arr = lists[i][1];
      if (!Array.isArray(arr)) continue;
      for (var k = 0; k < arr.length; k++) {
        v = String(arr[k] || "").trim();
        if (v) out[lists[i][0]].push(v);
      }
    }
    return out;
  }
  function chooseDrop(drops) {
    drops = Array.isArray(drops) ? drops : [];
    /* 密室副本的必需碎片：即使没配拾取关键字/关闭自动拾取/配了不拾取也要先捡 */
    var dg = farm.dungeon;
    if (dg && dg.enabled && dg.id === "mishi") {
      for (var m = 0; m < drops.length; m++) {
        var md = drops[m];
        if (!md || !MISHI_MUST_RE.test(md)) continue;
        if (dropSkip[md] && dropSkip[md] > Date.now()) continue;
        return md;
      }
    }
    /* 关掉「自动拾取」：所有物品都不捡 */
    if (farm.pickup === false) return null;
    var dgKw = dgKeywords();
    var names = Array.isArray(farm.pickupNames) ? farm.pickupNames : [];
    var kws = [];
    var i, j;
    for (i = 0; i < names.length; i++) {
      var kw = String(names[i] || "").trim();
      if (kw) kws.push(kw);
    }
    /* 副本关键字拾取：和主关键字规则叠加，同属最高优先级的关键字 */
    for (i = 0; i < dgKw.pickup.length; i++) kws.push(dgKw.pickup[i]);
    var all = [];
    for (i = 0; i < (drops || []).length; i++) {
      var dn = drops[i];
      if (!dn) continue;
      if (dropSkip[dn] && dropSkip[dn] > Date.now()) continue;
      /* 药囊满时药品捡不起来，暂时跳过药品；其它类型不受影响 */
      if (POTION_RE.test(dn) && potionBlockUntil > Date.now()) continue;
      /* 副本关键字不拾取：优先级最高，命中直接排除（高于关键字拾取/技能书/元素石） */
      var skipHit = false;
      for (j = 0; j < dgKw.skip.length; j++) if (dn.indexOf(dgKw.skip[j]) >= 0) { skipHit = true; break; }
      if (skipHit) continue;
      all.push(dn);
    }
    if (!all.length) return null;
    /* 1) 关键字：包含即拾取，最高优先级（技能书/元素石关了也照样按关键字捡） */
    for (i = 0; i < all.length; i++) {
      for (j = 0; j < kws.length; j++) if (all[i].indexOf(kws[j]) >= 0) return all[i];
    }
    /* 2) 开启「拾取技能书」→ 捡《…》 */
    if (farm.pickupBooks !== false) {
      for (j = 0; j < all.length; j++) if (/《.+》/.test(all[j])) return all[j];
    }
    /* 3) 开启「拾取元素石」→ 捡 红宝石/蓝宝石/水晶/绿宝石 */
    if (farm.pickupGems !== false) {
      for (j = 0; j < all.length; j++) if (GEM_RE.test(all[j])) return all[j];
    }
    return null;
  }

  /* 地面物品太多时只显示一部分并给一个「更多」；聊天框里的「更多」不能点 */
  function clickDropMore() {
    var texts = collectTexts();
    var foundY = null, viewY = null, more = null, i;
    for (i = 0; i < texts.length; i++) {
      if (foundY === null && texts[i].text === "发现") foundY = texts[i].gy;
      if (viewY === null && texts[i].text === "察看") viewY = texts[i].gy;
    }
    for (i = 0; i < texts.length; i++) {
      if (!texts[i].touch || texts[i].text !== "更多") continue;
      if (foundY !== null && texts[i].gy <= foundY) continue;  /* 聊天记录区的「更多」 */
      if (viewY !== null && texts[i].gy > viewY) continue;
      more = texts[i];
      break;
    }
    if (!more) return Promise.resolve(false);
    /* 同一房间短时间内只展开一次，避免游戏不响应时反复点 */
    if (lastMoreRoom === (lastState && lastState.room) && Date.now() - lastMoreAt < 20000) return Promise.resolve(false);
    lastMoreRoom = lastState && lastState.room;
    lastMoreAt = Date.now();
    log("info", "地面物品过多，点「更多」展开");
    return clickLabel("更多", { y: more.gy });
  }

  /* 该喝什么药：先血后魔 */
  function needPotion() {
    var pot = farm.potions || {};
    var hp = hpPct();
    var mp = mpPct();
    if (pot.hp && pot.hp.enabled !== false && hp !== null && hp < num(pot.hp.pct, 35)) return "hp";
    if (pot.mp && pot.mp.enabled !== false && mp !== null && mp < num(pot.mp.pct, 20)) return "mp";
    return null;
  }

  function handleModal(st) {
    if (st.modal === "safety") {
      /* 副本入口：安全提示只是盖在上面，下面的「立即开启」还能点；
         点「下次再说」会把整个副本面板关掉，所以先不关它 */
      if (dungeonOn() && dg.step < 0 && hasLabel("立即进入！")) {
        log("info", "副本：立即进入");
        return clickLabel("立即进入！").then(function () { return sleep(1800); });
      }
      if (dungeonOn() && dg.step < 0 && hasLabel("立即开启")) {
        if (dg.launchAt && Date.now() - dg.launchAt < 8000) return Promise.resolve(false);
        dg.launchAt = Date.now();
        dg.panelOpen = true;
        var ds = dgScript();
        var dn = ds ? ds.name : "密室";
        log("info", "副本：开启【" + dn + "】");
        return clickRow(dn, "立即开启").then(function (ok) {
          if (!ok) log("warn", "没找到【" + dn + "】那一行的「立即开启」");
          return sleep(1500);
        });
      }
      return clickAny(["下次再说", "确定"]);
    }
    if (st.modal === "notMine") {
      if (lastDropLabel) {
        dropSkip[lastDropLabel] = Date.now() + 120000;
        log("info", "跳过非本人物品: " + lastDropLabel);
      }
      return clickAny(["返回游戏", "返回房间"]);
    }
    if (st.modal === "pickup") {
      if (hasLabel("拾取") || hasLabel("捡取") || hasLabel("确定")) {
        return clickAny(["拾取", "捡取", "确定"]).then(function (ok) {
          if (ok) { recordPickup(lastDropLabel); return true; }
          if (lastDropLabel) dropSkip[lastDropLabel] = Date.now() + 120000;
          log("info", "拾取按钮没生效: " + lastDropLabel);
          return clickAny(["返回游戏", "返回房间"]);
        });
      }
      /* 只有「返回」：物品已经进背包了，这个面板只是提示 */
      log("info", "已拾取: " + lastDropLabel);
      recordPickup(lastDropLabel);
      return clickAny(["返回游戏", "返回", "返回房间"]).then(function () { return true; });
    }
    if (st.modal === "bagFull") {
      /* 药囊/物品箱容量各自独立：药囊满只挡药品，不影响其它类型 */
      var fullName = lastDropLabel || "";
      var fullKind = st.fullKind || (POTION_RE.test(fullName) ? "potion" : "item");
      if (fullKind === "potion" || POTION_RE.test(fullName)) potionBlockUntil = Date.now() + 90000;
      if (fullName) dropSkip[fullName] = Date.now() + 120000;
      if (Date.now() - bagFullLoggedAt > 60000) {
        bagFullLoggedAt = Date.now();
        log("warn", (fullKind === "potion" ? "药囊已满，跳过: " : "物品栏已满，跳过: ") + (fullName || "未知物品"));
      }
      /* 副本内物品栏/背包满了：暂停脚本，等人工清理后再继续（药囊满不暂停） */
      if (dungeonOn() && (fullKind === "item" || /碎片|指引|光明/.test(fullName))) {
        pauseLocally();
        log("warn", fullKind === "potion" ? "副本材料捡不起来（背包满），暂停副本，先清背包" : "物品栏已满，暂停副本，先清理背包再继续");
      }
      return clickAny(["返回游戏", "返回房间"]);
    }
    if (st.modal === "vip") {
      return clickAny(["返回游戏", "返回房间"]).then(function (ok) {
        if (!ok) {
          pauseLocally();
          log("warn", "VIP 面板无返回按钮，暂停挂机");
        }
        return ok;
      });
    }
    var dismiss = (farm.dismiss || []).concat(["返回游戏", "返回房间"]);
    return clickAny(dismiss);
  }

  /* 弹出的功能面板一律先归位到房间（技能面板的「配置」是切换默认技能，不在这里改） */
  /* 技能面板顶部会写「默认[当前技能]」，读它就能知道人物真正的默认技能 */
  function panelDefaultSkill() {
    var texts = collectTexts();
    for (var i = 0; i < texts.length; i++) {
      var m = /^默认\[(.+?)\]$/.exec(texts[i].text);
      if (m) return m[1];
    }
    return null;
  }

  function handlePanel() {
    var shown = panelDefaultSkill();
    if (shown && currentSkill !== shown) currentSkill = shown;
    if (wantSkill && hasLabel("配置")) {
      var target = wantSkill;
      wantSkill = null; /* 无论成败只尝试一次，避免每 4 秒反复开关面板 */
      if (shown === target) {
        log("info", "当前默认技能已是 " + target);
      } else if (clickSkillConfig(target)) {
        currentSkill = target;
        log("info", "切换默认技能 → " + target);
        return Promise.resolve(true);
      } else {
        /* 没发现可切换的技能：保持当前默认技能不变，一段时间内不再为它反复开关技能面板 */
        skillMiss[target] = Date.now() + 300000; /* ponytail: 固定 5 分钟冷却，配置更新时清空 */
        log("warn", "技能面板里没找到「" + target + "」，保持当前技能不变");
      }
    }
    return clickFirst(["返回游戏", "返回房间", "返回场景", "返回上级", "返回"]);
  }

  function handleBattle(st) {
    if (farm.fight === false && routeStays()) return stayInRoom();
    /* 真正的战斗界面一定有「逃跑」；只剩战斗日志时不要乱点（会点到导航栏的功能） */
    if (!hasLabel("逃跑")) return Promise.resolve(false);
    /* 关闭战斗：不点技能也不逃跑，战斗交给游戏/玩家处理，机器人只等它结束 */
    if (farm.fight === false) return Promise.resolve(false);
    /* 战斗界面血条/蓝条旁的「+」就是喝药：左边加血、右边加魔 */
    var kind = needPotion();
    if (kind && hasLabel("+") && Date.now() - lastHealAt > 3000) {
      lastHealAt = Date.now();
      var pctNow = kind === "hp" ? hpPct() : mpPct();
      log("info", (kind === "hp" ? "战斗中加血" : "战斗中加魔") + " (" + kind + " " + (pctNow === null ? "?" : Math.round(pctNow)) + "%)");
      return clickLabel("+", { index: kind === "hp" ? 0 : 1 });
    }
    /* 战斗由服务端按默认技能自动推进，这里只点「察看」刷新战况，确认是否已结束 */
    var gap = num(settings.battleViewMs, 1200);
    if (Date.now() - lastCheckAt < gap) return Promise.resolve(false);
    if (!hasLabel("察看")) return Promise.resolve(false);
    lastCheckAt = Date.now();
    return clickLabel("察看", { noScroll: true });
  }

  function handleTarget() {
    /* 每行可攻击的目标才有「攻击」；全在「(战斗中)」说明列表没有可下手的对象 */
    var texts = collectTexts();
    var attackable = false;
    for (var i = 0; i < texts.length; i++) {
      if (texts[i].touch && texts[i].text === "攻击") { attackable = true; break; }
    }
    if (!attackable) {
      /* 目标都在「(战斗中)」——被别人占了，记下来换房间，别反复点它 */
      if (lastMonsterLabel) {
        monsterBlocked[lastMonsterLabel] = Date.now() + 45000;
        log("info", "目标被占用，跳过: " + lastMonsterLabel);
      }
      return clickFirst(["返回游戏", "返回房间"]).then(function () {
        return sleep(300);
      });
    }
    var dungeonStep = dungeonOn() && dgScript() && dgScript().steps[dg.step];
    var forceGroup = dungeonStep && dungeonStep.attack === "group";
    var group = forceGroup || farm.attackMode === "group" ? "群攻" : "攻击";
    var attackButtons = forceGroup ? ["群攻", "翻页"] : [group, "攻击", "翻页"];
    return clickFirst(attackButtons).then(function (ok) {
      return ok ? sleep(800) : clickAny(["返回游戏", "返回房间"]);
    });
  }

  /* 该打什么技能：绑定优先，其次默认技能 */
  function desiredSkill(monsterName) {
    var sk = farm.skills || {};
    if (sk.auto !== true) return null;
    var map = Array.isArray(sk.map) ? sk.map : [];
    if (monsterName) {
      for (var i = 0; i < map.length; i++) {
        var m = map[i];
        if (!m || !m.monster || !m.skill) continue;
        if (monsterName.indexOf(m.monster) >= 0) return m.skill;
      }
    }
    return sk.default || null;
  }

  /* 技能面板里每一行是「技能名 → 使用 → 配置」，点该技能那一行的「配置」= 设为默认释放 */
  function clickSkillConfig(name) {
    var texts = collectTexts();
    var row = null;
    for (var i = 0; i < texts.length; i++) {
      var t = texts[i].text;
      if (t === name || t.indexOf(name + "(") === 0 || t.indexOf(name + "（") === 0) {
        row = texts[i];
        break;
      }
    }
    if (!row) return false;
    var idx = -1;
    var seen = 0;
    for (var j = 0; j < texts.length; j++) {
      if (!texts[j].touch || texts[j].text !== "配置") continue;
      if (texts[j].gy >= row.gy - 2) {
        idx = seen;
        break;
      }
      seen++;
    }
    if (idx < 0) return false;
    clickLabel("配置", { index: idx });
    return true;
  }

  function eliteSkipped(name) {
    return !!farm.skipElite && name.indexOf("[精]") === 0;
  }

  /* 特殊怪：灵魂怪（弗丽嘉的灵魂/维达的灵魂…）点了只会开面板，打了也没有收益 */
  var SPECIAL_RE = /灵魂/;
  function specialSkipped(name) {
    return SPECIAL_RE.test(name || "");
  }

  /* 在标题下方最近的同类按钮上点一下（副本列表每行都有「立即开启」） */
  function clickRow(titlePart, btnText) {
    var texts = collectTexts();
    var ty = -1, i, k;
    for (i = 0; i < texts.length; i++) {
      if (texts[i].text.indexOf(titlePart) >= 0) { ty = texts[i].gy; break; }
    }
    if (ty < 0) return Promise.resolve(false);
    var best = -1, bestDy = 1e9;
    for (i = 0; i < texts.length; i++) {
      var t = texts[i];
      if (!t.touch || t.text !== btnText) continue;
      var dy = t.gy - ty;
      if (dy >= -10 && dy < 160 && Math.abs(dy) < Math.abs(bestDy)) { best = i; bestDy = dy; }
    }
    if (best < 0) return Promise.resolve(false);
    var idx = 0;
    for (k = 0; k < best; k++) if (texts[k].touch && texts[k].text === btnText) idx++;
    return clickLabel(btnText, { index: idx });
  }

  /* ---------------- 副本模式 ---------------- */
  var dg = {
    step: -1, act: 0, recorded: false, awaitRoom: false, roomAtGo: null, roomAtGoTs: 0,
    enterPhase: 0, finishIdx: 0, tries: 0, lastSave: 0, enterTries: 0,
    panelOpen: false, launchAt: 0, run: 1
  };

  function dungeonTotalRuns() {
    var d = farm.dungeon || {};
    if (!d.repeat) return 1;
    return Math.max(1, Math.floor(num(d.repeatCount, 1)));
  }
  function resetDungeonRound() {
    dg.step = -1; dg.act = 0; dg.recorded = false; dg.awaitRoom = false;
    dg.roomAtGo = null; dg.roomAtGoTs = 0; dg.enterPhase = 0; dg.finishIdx = 0;
    dg.tries = 0; dg.enterTries = 0;
    dg.panelOpen = false; dg.launchAt = 0;
  }

  function dungeonPanelBusy() {
    if (!dungeonOn()) return false;
    if (dg.enterPhase > 0) return true;
    var D = dgScript();
    if (!D) return false;
    var step = D.steps[dg.step];
    if (!step) return false;
    var act = window.DYDungeon.actionsOf(step)[dg.act];
    return !!(act && (act.type === "enter" || act.type === "use"));
  }

  function dungeonOn() {
    return !!(farm.dungeon && farm.dungeon.enabled);
  }
  function dgScript() {
    return window.DYDungeon ? window.DYDungeon.byId(farm.dungeon.id) : null;
  }
  function saveLearned() {
    if (!farm.dungeon) return;
    var now = Date.now();
    if (now - dg.lastSave < 3000) return;
    dg.lastSave = now;
    api("/api/dungeon/learned", {
      method: "PUT", body: farm.dungeon.learned
    }).catch(function (e) { log("warn", "房间记录保存失败: " + e.message); });
  }

  function handleDungeon(st) {
    var D = dgScript();
    if (!D) {
      log("warn", "没有副本脚本: " + (farm.dungeon && farm.dungeon.id));
      pauseLocally();
      return Promise.resolve(false);
    }

    /* 还没进副本：在广场先走「副本冒险 → 密室 → 立即开启」 */
    if (dg.step < 0 &&
        (hasLabel("副本冒险") || dg.panelOpen || hasLabel("立即进入！"))) {
      if (hasLabel("立即进入！")) {
        log("info", "副本：立即进入");
        return clickLabel("立即进入！").then(function () { return sleep(1800); });
      }
      dg.enterTries = (dg.enterTries || 0) + 1;
      if (dg.enterTries > 20) { pauseLocally(); log("warn", "副本入口点不开，暂停"); return Promise.resolve(false); }
      if (!dg.panelOpen) {
        log("info", "副本：打开「副本冒险」");
        dg.panelOpen = true;
        return clickLabel("副本冒险").then(function () { return sleep(1200); });
      }
      if (hasLabel("确定") || hasLabel("进入副本")) {
        log("info", "副本：确认进入");
        return clickAny(["确定", "进入副本"]).then(function () { return sleep(1500); });
      }
      if (hasLabel("立即开启")) {
        if (dg.launchAt && Date.now() - dg.launchAt < 8000) return Promise.resolve(false);
        dg.launchAt = Date.now();
        log("info", "副本：开启【" + D.name + "】");
        return clickRow(D.name, "立即开启").then(function (ok) {
          if (!ok) { log("warn", "没找到【" + D.name + "】那一行的「立即开启」"); dg.panelOpen = false; }
          return sleep(1600);
        });
      }
      dg.panelOpen = false;
      return Promise.resolve(false);
    }

    if (dg.step < 0) {
      dg.panelOpen = false;
      var start = num(farm.dungeon.startStep, -1);
      var hit = window.DYDungeon.matchRoom((farm.dungeon.learned || {})[D.id], st.room, D);
      /* 内置流程能定位当前房间就按内置流程走；明确选了起始步时以选择为准（否则选了也会被当前房间覆盖） */
      if (start >= 0) dg.step = Math.min(start, D.steps.length - 1);
      else if (hit >= 0 && hit < D.steps.length) dg.step = hit;
      else if (/广场/.test(st.room || "")) return Promise.resolve(false);
      else dg.step = 0;
      dg.act = 0; dg.recorded = false; dg.awaitRoom = false; dg.enterPhase = 0;
      var totalRuns = dungeonTotalRuns();
      log("info", "副本[" + D.name + "]" + (totalRuns > 1 ? " 第 " + (dg.run || 1) + "/" + totalRuns + " 次" : "") + " 开始：第 " + (dg.step + 1) + "/" + D.steps.length + " 步" + (st.room ? " @" + st.room : ""));
    }

    /* 换房间的等待：房间名真的变了才推进步骤 */
    if (dg.awaitRoom) {
      if (st.room && st.room !== dg.roomAtGo) {
        dg.awaitRoom = false;
        dg.step = num(dg.awaitStep, dg.step) + 1;
        dg.act = 0;
        dg.recorded = false;
        log("info", "副本进入第 " + (dg.step + 1) + " 步 @" + st.room);
        return Promise.resolve(true);
      }
      if (Date.now() - dg.roomAtGoTs < 6000) return Promise.resolve(false);
      log("warn", "换房间没生效，重试出口");
      dg.awaitRoom = false;
    }

    /* 记录房间名（每步只记一次，供中途开始） */
    if (!dg.recorded && st.room && !hasLabel("副本冒险")) {
      dg.recorded = true;
      farm.dungeon.learned = farm.dungeon.learned || {};
      var L = farm.dungeon.learned[D.id] || (farm.dungeon.learned[D.id] = {});
      if (L[String(dg.step)] !== st.room) {
        L[String(dg.step)] = st.room;
        log("info", "记录房间 第" + (dg.step + 1) + "步 = " + st.room);
        saveLearned();
      }
    }

    /* 副本里的掉落照捡（合成材料就靠它）；满了的单个物品已在 bagFull 里屏蔽 */
    if (st.drops && st.drops.length) {
      var drop = chooseDrop(st.drops);
      if (drop) {
        lastDropLabel = drop;
        return clickLabel(drop, { pickup: true }).then(function () { return sleep(300); }).then(function () { return true; });
      }
    }

    var step = D.steps[dg.step];
    if (!step) return Promise.resolve(false);
    var acts = window.DYDungeon.actionsOf(step);

    /* alwaysKill 副本：房间里有怪就必须先清完。不依赖步骤里写没写 kill，也不允许越过去走出口/楼梯/结束 */
    if (D.alwaysKill && st.monsters && st.monsters.length) {
      var curAct = acts[dg.act];
      if (!curAct || curAct.type !== "kill") {
        var forced = st.monsters[0];
        lastMonsterLabel = forced.name;
        log("info", "副本强制打怪: " + forced.name + (forced.count > 1 ? " ×" + forced.count : ""));
        return clickLabel(forced.name).then(function () { return sleep(400); }).then(function () { return true; });
      }
    }

    if (dg.act >= acts.length) return dungeonGo(st, step, D);
    return dungeonAct(acts[dg.act], st, D).then(function (done) {
      if (done) dg.act++;
      return true;
    });
  }

  function dungeonGo(st, step, D) {
    if (step.done || !step.go) return dungeonFinish(st, D);
    var exits = st.exits || [];
    var label = exitLabelFor(step.go, exits) || step.go;
    if (!hasLabel(label)) {
      dg.tries = (dg.tries || 0) + 1;
      if (dg.tries === 8) log("warn", "找不到出口 " + step.go + "（第 " + (dg.step + 1) + " 步），等它出现");
      if (dg.tries > 30) {
        dg.tries = 0;
        pauseLocally();
        log("warn", "出口 " + step.go + " 一直没出现，暂停副本");
      }
      return Promise.resolve(false);
    }
    dg.tries = 0;
    log("info", "副本 " + step.go + "（第 " + (dg.step + 1) + " 步）");
    return clickLabel(label).then(function (sent) {
      if (!sent) return false;
      dg.roomAtGo = st.room;
      dg.roomAtGoTs = Date.now();
      dg.awaitStep = dg.step;
      dg.awaitRoom = true;
      dg.enterPhase = 0;
      return true;
    });
  }

  function dungeonAct(act, st, D) {
    var i, k;
    if (act.type === "kill") {
      if (hasLabel("攻击") && !st.room) { /* 人物面板标题会跨行，用「攻击」+ 不在房间里判断 */
        if (D.steps[dg.step] && D.steps[dg.step].attack === "group") {
          log("info", "副本等待群攻按钮: " + (st.panel || ""));
          return clickFirst(["群攻", "翻页"]).then(function (ok) {
            return ok ? sleep(400).then(function () { return false; }) : false;
          });
        }
        log("info", "副本攻击: " + (st.panel || ""));
        return clickLabel("攻击").then(function () { return sleep(400); }).then(function () { return false; });
      }
      var want = act.value;
      var list = st.monsters || [];
      var pick = null;
      for (i = 0; i < list.length && !pick; i++) {
        var nm = list[i].name;
        if (want === "all") { pick = list[i]; break; }
        for (k = 0; k < want.length; k++) if (nm.indexOf(want[k]) >= 0) { pick = list[i]; break; }
      }
      if (!pick) return Promise.resolve(true);
      lastMonsterLabel = pick.name;
      log("info", "副本打怪: " + pick.name + (pick.count > 1 ? " ×" + pick.count : ""));
      return clickLabel(pick.name).then(function () { return sleep(400); }).then(function () { return false; });
    }
    if (act.type === "enter") {
      var pair = act.value || [];
      if (!dg.enterPhase) dg.enterPhase = 1;
      if (dg.enterPhase === 1) {
        if (!hasLabel(pair[0])) {
          if (!st.room) return Promise.resolve(false); /* 还在战斗/面板，等回到房间再看 */
          dg.enterPhase = 0;
          return Promise.resolve(true);
        }
        log("info", "副本进入: " + pair[0]);
        return clickLabel(pair[0]).then(function (sent) {
          if (sent) {
            dg.enterPhase = 2;
            dg.enterAt = Date.now();
            dg.roomAtEnter = st.room;
          }
          return false;
        });
      }
      if (!hasLabel(pair[1])) {
        /* 第二个按钮可能晚一点才出来 */
        if (Date.now() - (dg.enterAt || 0) < 5000) return Promise.resolve(false);
        /* 点了楼梯却弹出拒绝文本：缺合成材料，别继续走下一步（更不要去找出口） */
        var refusal = (st.lines || []).some(function (l) {
          return /再来进入|黑暗一片|无法进入|缺少|需要.*指引/.test(l);
        });
        if (!refusal && st.room && st.room !== dg.roomAtEnter) {
          dg.enterPhase = 0;
          dg.recorded = true;
          return Promise.resolve(true);
        }
        pauseLocally();
        log("warn", refusal ? "楼梯进不去：缺少合成材料，暂停副本" : "未确认进入「" + pair[1] + "」，暂停副本");
        return Promise.resolve(false);
      }
      log("info", "副本前往: " + pair[1]);
      return clickLabel(pair[1]).then(function (sent) {
        return sent && waitForRoom(dg.roomAtEnter, 6000);
      }).then(function (room) {
        if (!room) return false;
        dg.enterPhase = 0;
        dg.recorded = true;
        return true;
      });
    }
    if (act.type === "use") return useItemFromBag(act.value);
    if (act.type === "done") return dungeonFinish(st, D);
    return Promise.resolve(true);
  }

  function switchToPageWatchMode(name, completed) {
    farm = mergeFarm(farm, { fight: false, routeMode: "stay", dungeon: { enabled: false } });
    dg.run = 1;
    resetDungeonRound();
    return api("/api/self/dungeon-finished", { method: "POST" })
      .then(function () {
        log("info", "副本[" + name + "]已完成 " + completed + " 次，已退出副本模式，切换为页面挂机查看模式");
      })
      .catch(function (e) {
        log("warn", "副本完成后配置保存失败：" + e.message);
      });
  }

  function dungeonFinish(st, D) {
    var leaveLabel = hasLabel("离开副本") ? "离开副本" : hasLabel("回到广场") ? "回到广场" : null;
    if (leaveLabel) {
      log("info", "副本结束：" + leaveLabel);
      return clickLabel(leaveLabel).then(function (sent) {
        return sent && waitForRoom(st.room, 6000);
      }).then(function (room) {
        if (!room) return false;
        var total = dungeonTotalRuns();
        var run = dg.run || 1;
        if (run < total) {
          return restoreDungeonStartStep().then(function () {
            dg.run = run + 1;
            resetDungeonRound();
            log("info", "副本[" + D.name + "] 第 " + run + "/" + total + " 次完成，继续第 " + dg.run + "/" + total + " 次");
            return true;
          });
        }
        return restoreDungeonStartStep().then(function () {
          return switchToPageWatchMode(D.name, Math.min(run, total));
        }).then(function () { return true; });
      });
    }
    var exits = st.exits || [];
    if (!exits.length) return Promise.resolve(false);
    var pick = exits[Math.abs(dg.finishIdx++) % exits.length];
    if (!hasLabel(pick.label)) return Promise.resolve(false);
    log("info", "副本收尾：走 " + pick.label);
    return clickLabel(pick.label).then(function () { return sleep(600); }).then(function () { return false; });
  }

  /* 背包：物品 → 最后一页 → 往前翻找关键词 → 点它 → 使用 → 返回游戏 */
  function useItemFromBag(keyword) {
    var failure = "背包里没找到「" + keyword + "」";
    var attempt = 0;
    var maxAttempts = 3;
    function first(list) {
      for (var i = 0; i < list.length; i++) if (hasLabel(list[i])) return list[i];
      return null;
    }
    function findItem() {
      var texts = collectTexts();
      var frag = null;
      for (var i = texts.length - 1; i >= 0; i--) {
        if (!texts[i].touch || texts[i].text.indexOf(keyword) < 0) continue;
        /* 已经合成的完整物品（名字不带「碎片」）无需再使用 */
        if (texts[i].text.indexOf("碎片") < 0) return { text: texts[i].text, done: true };
        if (!frag) frag = texts[i].text;
      }
      return frag ? { text: frag, done: false } : null;
    }
    function pageNums() {
      var out = [], texts = collectTexts();
      for (var i = 0; i < texts.length; i++) {
        var mm = /^-(\d+)-$/.exec(texts[i].text);
        if (mm && texts[i].touch) out.push(Number(mm[1]));
      }
      return out;
    }
    function gotoPageNo(n) {
      var texts = collectTexts();
      for (var i = 0; i < texts.length; i++) {
        if (texts[i].touch && texts[i].text === "-" + n + "-") {
          return clickLabel(texts[i].text).then(function (sent) {
            return sent ? sleep(450).then(function () { return true; }) : false;
          });
        }
      }
      return Promise.resolve(false);
    }
    function useFound(item) {
      failure = "打不开物品「" + item + "」";
      var before = null;
      return clickLabel(item).then(function (sent) {
        if (!sent) return false;
        failure = "没找到「使用」按钮，物品「" + item + "」";
        return waitFor(function () { return first(["使用", "使用物品"]); }, 2000);
      }).then(function (use) {
        if (!use) return false;
        failure = "未确认使用成功，物品「" + item + "」";
        before = new Set(collectTexts().map(function (t) { return t.text; }));
        var badRe = /缺少|不足|无法使用|使用失败|合成失败|不能使用/;
        return clickLabel(use).then(function (sent) {
          if (!sent) return false;
          return waitFor(function () {
            var now = collectTexts();
            var added = now.filter(function (t) { return !before.has(t.text); });
            if (added.some(function (t) { return badRe.test(t.text); })) return true;
            if (added.some(function (t) {
              return !/缺少|不足|无法|不能|失败|未能/.test(t.text) &&
                /使用成功|合成成功|成功(?:使用|合成)|已合成|已使用|获得了|获得\[/.test(t.text);
            })) return true;
            /* 界面已切换、使用按钮消失且暂无失败提示，按成功处理（合成后物品直接消失/换新） */
            return added.length > 0 && !now.some(function (t) { return t.touch && t.text === "使用"; });
          }, 3000);
        });
      }).then(function (changed) {
        if (!changed || !before) return false;
        var now = collectTexts();
        return !now.some(function (t) {
          return !before.has(t.text) && /缺少|不足|无法使用|使用失败|合成失败|不能使用/.test(t.text);
        });
      });
    }
    function scanBack(pages) {
      var hit = findItem();
      if (hit) return hit.done ? Promise.resolve(true) : useFound(hit.text);
      if (!pages.length) return false;
      return gotoPageNo(pages.shift()).then(function (sent) { return sent && scanBack(pages); });
    }
    function attemptUse() {
      failure = "背包里没找到「" + keyword + "」";
      var epoch = pauseEpoch;
      return (hasLabel("物品") ? clickLabel("物品").then(function (sent) {
        return sent ? sleep(800).then(function () { return true; }) : false;
      }) : Promise.resolve(true)).then(function (opened) {
        if (!opened || !canClick() || pauseEpoch !== epoch) return false;
        var pages = pageNums().sort(function (a, b) { return b - a; });
        if (!pages.length) return scanBack([]);
        return gotoPageNo(pages.shift()).then(function (sent) { return sent && scanBack(pages); });
      }).then(function (used) {
        if (pauseEpoch !== epoch || !canClick()) return !!used;
        var back = first(["返回游戏", "返回", "关闭"]);
        return (back ? clickLabel(back) : Promise.resolve()).then(function () { return !!used; });
      });
    }
    function retry() {
      attempt++;
      return attemptUse().then(function (used) {
        if (used || !canClick()) return used;
        if (attempt < maxAttempts) {
          log("warn", "合成未确认，第 " + attempt + "/" + maxAttempts + " 次失败，准备重试：" + failure);
          return sleep(700).then(retry);
        }
        pauseLocally();
        log("warn", failure + "，已重试 " + maxAttempts + " 次，暂停副本");
        return false;
      });
    }
    return retry();
  }


  function routeStays() {
    var route = Array.isArray(farm.route) ? farm.route.filter(Boolean) : [];
    return farm.routeMode === "stay" || (!route.length && farm.routeMode !== "firstExit");
  }
  var stationaryNotice = false;
  function stayInRoom() {
    if (!stationaryNotice) {
      stationaryNotice = true;
      log("info", "不移动模式已启用：保持当前房间，每 5 秒检查查看按钮");
    }
    return inspectRoom();
  }

  function handleRoom(st) {
    if (dungeonOn()) return handleDungeon(st);
    if (farm.fight === false) {
      if (routeStays()) return stayInRoom();
      return goNextRoom(st);
    }


    if (st.drops.length) {
      var pick = chooseDrop(st.drops);
      if (pick) {
        lastDropLabel = pick;
        return clickLabel(pick, { pickup: true }).then(function () { return sleep(300); });
      }
    }
    if (st.dropMore) return clickDropMore().then(function (ok) { return ok ? sleep(400).then(function () { return true; }) : false; });

    if (st.monsters.length) {
      var mon = null;
      for (var j = 0; j < st.monsters.length; j++) {
        var mname = st.monsters[j].name;
        if (eliteSkipped(mname) || specialSkipped(mname)) continue;
        if (monsterBlocked[mname] && monsterBlocked[mname] > Date.now()) continue;
        mon = st.monsters[j];
        break;
      }
      if (mon) {
        lastMonsterLabel = mon.name;
        /* 该怪物绑定的技能与当前不同：先切技能，再开打 */
        var want = desiredSkill(mon.name);
        if (want && want !== currentSkill && !wantSkill && Date.now() - lastSwitchAt > 4000 && !(skillMiss[want] && skillMiss[want] > Date.now())) {
          lastSwitchAt = Date.now();
          wantSkill = want;
          return clickLabel("技能");
        }
        return clickLabel(mon.name).then(function () { return sleep(400); });
      }
    }

    if (routeStays()) return stayInRoom();
    return goNextRoom(st);
  }
  var lastIdleViewAt = 0;
  var lastViewMissingLogAt = 0;
  function inspectRoom() {
    var now = Date.now();
    if (now - lastIdleViewAt < 5000) return Promise.resolve(false);
    var texts = collectTexts();
    var view = null;
    for (var i = 0; i < texts.length; i++) {
      if (texts[i].touch && (texts[i].text === "查看" || texts[i].text === "察看")) { view = texts[i]; break; }
    }
    if (!view) {
      if (!lastViewMissingLogAt) lastViewMissingLogAt = now;
      else if (now - lastViewMissingLogAt >= 15000) {
        lastViewMissingLogAt = now;
        log("warn", "不移动模式未检测到可点击的「查看/察看」按钮");
      }
      return Promise.resolve(false);
    }
    lastViewMissingLogAt = 0;
    lastIdleViewAt = now;
    return clickLabel(view.text, { silentLog: true, noScroll: true }).then(function (sent) {
      if (sent) log("info", "不移动模式点击「" + view.text + "」刷新房间状态");
      return sent;
    });
  }


  var EXIT_WORDS = ["北", "东北", "东", "东南", "南", "西南", "西", "西北", "上", "下", "出", "回"];

  function exitLabelFor(entry, exits) {
    for (var i = 0; i < exits.length; i++) {
      if (exits[i].dir === entry || exits[i].room === entry || exits[i].label === entry) return exits[i].label;
    }
    return null;
  }

  function goNextRoom(st) {
    var exits = st.exits || [];
    var route = Array.isArray(farm.route) ? farm.route.filter(Boolean) : [];
    if (farm.routeMode === "stay" || (!route.length && farm.routeMode !== "firstExit")) return Promise.resolve(false);
    var once = farm.routeMode === "once" || farm.routeMode === "normal"; /* 普通模式：走完停在原地 */
    var label = null;
    var nextIdx = routeIdx;
    if (farm.routeMode === "firstExit" && exits.length) {
      label = exits[0].label;
    } else if (route.length) {
      if (once && routeIdx >= route.length) return Promise.resolve(false);
      for (var k = 0; k < route.length; k++) {
        var idx = once ? routeIdx + k : (routeIdx + k) % route.length;
        if (idx >= route.length) break;
        var got = exitLabelFor(route[idx], exits);
        if (got && hasLabel(got)) {
          label = got;
          nextIdx = idx + 1;
          break;
        }
      }
      if (!label) {
        var first = once ? route[Math.min(routeIdx, route.length - 1)] : route[routeIdx % route.length];
        nextIdx = once ? Math.min(routeIdx + 1, route.length) : (routeIdx + 1) % route.length;
        label = exitLabelFor(first, exits) || first;
      }
    }
    if (!label) {
      for (var e = 0; e < exits.length; e++) {
        if (hasLabel(exits[e].label)) {
          label = exits[e].label;
          break;
        }
      }
    }
    if (!label) {
      var fallback = ((lastState && lastState.labels) || []).filter(function (t) {
        return EXIT_WORDS.indexOf(t) >= 0;
      });
      if (!fallback.length) return Promise.resolve(false);
      label = fallback[0];
    }
    var fromRoom = st.room;
    var epoch = pauseEpoch;
    return clickLabel(label).then(function (sent) {
      return sent && waitForRoom(fromRoom, 2500);
    }).then(function (after) {
      if (after) {
        routeIdx = nextIdx;
        routeFail = 0;
        log("info", "进入「" + after.room + "」");
        return true;
      }
      if (epoch !== pauseEpoch || !canClick()) return false;
      routeFail += 1;
      log("warn", "前往「" + label + "」失败 " + routeFail + "/3");
      if (routeFail >= 3) {
        routeFail = 0;
        pauseLocally();
        log("warn", "连续 3 次移动失败，暂停挂机");
      }
      return false;
    });
  }

  function handleUnknown(st) {
    var now = Date.now();
    if (!unknownSince) unknownSince = now;
    if (now - unknownSince < num(settings.unknownTimeoutMs, 10000)) return false;
    unknownSince = now;
    var sig = shortHash(signature(st));
    if (!active()) return false;
    pauseLocally();
    log("warn", "未识别状态，暂停挂机 sig=" + sig + " 前20行: " + st.lines.slice(0, 20).join(" | "));
    return false;
  }

  /* 同一 (标签, 画面签名) 3 秒内点 3 次无进展 → 暂停一次并告警（同一签名只告警一次） */
  var stuck = { key: "", n: 0, t: 0 };
  var warnedSigs = {};
  function stuckCheck(label, changed) {
    var now = Date.now();
    if (changed) {
      stuck.n = 0;
      return false;
    }
    var key = label + "|" + shortHash(signature());
    if (stuck.key !== key || now - stuck.t > 3000) {
      stuck.key = key;
      stuck.n = 0;
    }
    stuck.n += 1;
    stuck.t = now;
    if (stuck.n < 3) return false;
    stuck.n = 0;
    if (warnedSigs[key]) return true;
    warnedSigs[key] = true;
    log("warn", "同一动作重复无进展: " + label + " sig=" + shortHash(signature()));
    pauseLocally();
    return true;
  }

  function tick() {
    if (halted) return Promise.resolve();
    if (busy) return Promise.resolve();
    busy = true;
    busySince = Date.now();
    touchHeartbeat();
    tickEpoch = pauseEpoch;
    var st;
    try {
      st = buildState();
      lastState = st;
    } catch (e) {
      finishTick();
      log("error", "采集状态失败: " + e.message);
      return Promise.resolve();
    }
    /* 换房间后「被占用/非本人掉落」这些房间级标记全部作废 */
    if (st.room && st.room !== lastRoom) {
      lastRoom = st.room;
      monsterBlocked = {};
      dropSkip = {};
    }
    postState(st);
    updateOverlay(st);
    logScreenEvents(st);

    if (st.sessionLost) {
      finishTick();
      reloadOnce("连接已断开");
      return Promise.resolve();
    }
    /* 登录入口不算挂机动作：关掉「启用挂机」也要能进世界，否则监控看不到内容 */
    if (st.lines.indexOf("进入世界") >= 0) {
      return clickLabel("进入世界", { login: true }).then(function () { finishTick(); });
    }
    if (farm.enabled === false) {
      if (enabledNotice) {
        enabledNotice = false;
        log("warn", "「启用挂机」已关闭：只监控、不操作");
      }
      finishTick();
      return Promise.resolve();
    }
    if (!enabledNotice) {
      enabledNotice = true;
      log("info", "「启用挂机」已开启");
    }
    if (!active()) {
      finishTick();
      return Promise.resolve();
    }

    var cls = classify(st);
    if (cls === "unknown") handleUnknown(st);
    else unknownSince = 0;

    return runRuleEngine(st)
      .then(function (hit) {
        if (hit || !canClick()) return true;
        if (cls === "modal") return handleModal(st);
        if (cls === "panel" && (dungeonPanelBusy() || (dungeonOn() && (hasLabel("攻击") || dg.panelOpen || hasLabel("立即开启") || hasLabel("立即进入！") || hasLabel("进入副本") || hasLabel("确定") || hasLabel("查看其他等级副本>>"))))) return handleDungeon(st);
        if (cls === "battle") return handleBattle(st);
        if (cls === "target") return handleTarget(st);
        if (cls === "room") return handleRoom(st);
        if (cls === "panel") return handlePanel(st);
        return false;
      })
      .catch(function (e) {
        log("error", "tick 异常: " + e.message);
      })
      .then(function () {
        finishTick();
      });
  }

  function reloadOnce(reason) {
    var now = Date.now();
    if (now - lastReloadAt < 5000) return;
    lastReloadAt = now;
    log("warn", "页面重载: " + reason);
    flushLogs();
    setTimeout(function () {
      location.reload();
    }, 300);
  }

  /* ---------------- 浮层 ---------------- */
  function panelPrefs() {
    try {
      return JSON.parse(localStorage.getItem("dybot.panel") || "{}") || {};
    } catch (e) {
      return {};
    }
  }
  function savePanelPrefs(p) {
    try {
      localStorage.setItem("dybot.panel", JSON.stringify(p));
    } catch (e) {}
  }
  function pushOverlayLog(level, msg) {
    if (!overlayEls.log) return;
    var line = document.createElement("div");
    line.textContent = "[" + level + "] " + msg;
    line.style.color = level === "error" ? "#f87171" : level === "warn" ? "#fbbf24" : "#9ca3af";
    overlayEls.log.insertBefore(line, overlayEls.log.firstChild);
    while (overlayEls.log.childNodes.length > 5) overlayEls.log.removeChild(overlayEls.log.lastChild);
  }
  function ensureOverlay() {
    if (overlay) return;
    var st = stage();
    if (!st) return;
    overlay = document.createElement("div");
    overlay.id = "dybot-overlay";
    overlay.style.cssText =
      "position:fixed;top:8px;right:8px;z-index:2147483647;pointer-events:none;font:12px/1.45 system-ui,-apple-system,sans-serif;color:#e5e7eb;";
    overlay.innerHTML =
      '<div id="dybot-panel" style="pointer-events:auto;background:rgba(10,14,22,.88);border:1px solid #33415c;border-radius:8px;padding:8px 10px;width:212px;box-shadow:0 4px 16px rgba(0,0,0,.4)">' +
      '<div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">' +
      '<span id="dybot-dot" style="width:8px;height:8px;border-radius:50%;background:#4ade80;flex:none"></span>' +
      '<b id="dybot-title" style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></b>' +
      '<span style="flex:1"></span>' +
      '<button id="dybot-fold" style="all:unset;cursor:pointer;color:#94a3b8;padding:0 2px">–</button>' +
      "</div>" +
      '<div id="dybot-body">' +
      '<div id="dybot-room" style="color:#93c5fd;margin-bottom:4px">—</div>' +
      '<div style="display:flex;gap:4px;align-items:center"><span style="color:#94a3b8;width:24px">生命</span>' +
      '<div style="flex:1;height:6px;background:#1f2937;border-radius:3px;overflow:hidden"><div id="dybot-hpbar" style="height:100%;width:0;background:#ef4444"></div></div>' +
      '<span id="dybot-hptxt" style="width:56px;text-align:right;color:#cbd5e1">-</span></div>' +
      '<div style="display:flex;gap:4px;align-items:center;margin-top:3px"><span style="color:#94a3b8;width:24px">魔力</span>' +
      '<div style="flex:1;height:6px;background:#1f2937;border-radius:3px;overflow:hidden"><div id="dybot-mpbar" style="height:100%;width:0;background:#3b82f6"></div></div>' +
      '<span id="dybot-mptxt" style="width:56px;text-align:right;color:#cbd5e1">-</span></div>' +
      '<div id="dybot-info" style="margin-top:5px;color:#cbd5e1"></div>' +
      '<div id="dybot-battle" style="margin-top:4px;color:#fca5a5"></div>' +
      '<div style="display:flex;gap:6px;margin-top:7px">' +
      '<button id="dybot-toggle" style="flex:1;all:unset;cursor:pointer;text-align:center;background:#1f2937;border:1px solid #374151;border-radius:4px;padding:3px 0;color:#e5e7eb">暂停</button>' +
      '<button id="dybot-focus" style="flex:1;all:unset;cursor:pointer;text-align:center;background:#1f2937;border:1px solid #374151;border-radius:4px;padding:3px 0;color:#e5e7eb">仪表盘</button>' +
      "</div>" +
      '<div id="dybot-log" style="margin-top:6px;max-height:78px;overflow:hidden;font-size:11px"></div>' +
      "</div></div>";
    document.body.appendChild(overlay);
    overlayEls = {
      dot: overlay.querySelector("#dybot-dot"),
      title: overlay.querySelector("#dybot-title"),
      room: overlay.querySelector("#dybot-room"),
      hpbar: overlay.querySelector("#dybot-hpbar"),
      hptxt: overlay.querySelector("#dybot-hptxt"),
      mpbar: overlay.querySelector("#dybot-mpbar"),
      mptxt: overlay.querySelector("#dybot-mptxt"),
      info: overlay.querySelector("#dybot-info"),
      battle: overlay.querySelector("#dybot-battle"),
      toggle: overlay.querySelector("#dybot-toggle"),
      body: overlay.querySelector("#dybot-body"),
      log: overlay.querySelector("#dybot-log"),
      fold: overlay.querySelector("#dybot-fold")
    };
    overlayEls.title.textContent = LABEL;
    overlayEls.toggle.addEventListener("click", function () {
      if (changingControl) return;
      changingControl = true;
      controlEpoch++;
      api("/api/self/control", { method: "POST", body: { action: active() ? "pause" : "resume" } })
        .then(applyControl)
        .catch(function (e) { log("warn", "切换暂停状态失败: " + e.message); })
        .then(function () { changingControl = false; });
    });
    overlay.querySelector("#dybot-focus").addEventListener("click", function () {
      api("/api/self/control", { method: "POST", body: { action: "focus" } }).catch(function () {});
    });
    var prefs = panelPrefs();
    function applyCollapsed(collapsed) {
      overlayEls.body.style.display = collapsed ? "none" : "block";
      overlayEls.fold.textContent = collapsed ? "+" : "–";
      prefs.collapsed = collapsed;
      savePanelPrefs(prefs);
    }
    overlayEls.fold.addEventListener("click", function () {
      applyCollapsed(overlayEls.body.style.display !== "none");
    });
    applyCollapsed(!!prefs.collapsed);
    document.addEventListener(
      "keydown",
      function (e) {
        if (e.ctrlKey && e.shiftKey && (e.key === "B" || e.key === "b")) {
          overlay.style.display = overlay.style.display === "none" ? "" : "none";
        }
      },
      true
    );
  }
  function updateOverlay(st) {
    if (!overlay) return;
    var b = st.battle || {};
    var s = st.stats || {};
    overlayEls.dot.style.background = active() ? "#4ade80" : "#fbbf24";
    overlayEls.toggle.textContent = active() ? "暂停" : "继续";
    overlayEls.room.textContent = (st.room || (st.panel ? "面板:" + st.panel : "—")) + (st.modal ? " · " + st.modal : "");
    var hp = b.selfHp !== null && b.selfMaxHp ? b.selfHp / b.selfMaxHp : s.hp !== null && s.hpMax ? s.hp / s.hpMax : null;
    var hpTxt = b.selfHp !== null && b.selfMaxHp ? b.selfHp + "/" + b.selfMaxHp : s.hp !== null && s.hpMax ? s.hp + "/" + s.hpMax : "-";
    overlayEls.hpbar.style.width = hp === null ? "0%" : Math.max(0, Math.min(100, hp * 100)) + "%";
    overlayEls.hptxt.textContent = hpTxt;
    var mp = b.selfMp !== null && b.selfMaxMp ? b.selfMp / b.selfMaxMp : null;
    overlayEls.mpbar.style.width = mp === null ? "0%" : Math.max(0, Math.min(100, mp * 100)) + "%";
    overlayEls.mptxt.textContent = b.selfMp !== null ? b.selfMp + "/" + b.selfMaxMp : "-";
    var bits = [];
    if (s.level !== null) bits.push("Lv" + s.level);
    if (s.exp !== null) bits.push("Exp " + s.exp);
    if (s.gold !== null) bits.push("金币 " + s.gold);
    overlayEls.info.textContent = bits.join(" · ") || "—";
    overlayEls.battle.textContent =
      b.enemyName
        ? b.enemyName + " " + (b.enemyHp !== null ? b.enemyHp + "/" + b.enemyMaxHp : "") + (b.prepared ? " 准备【" + b.prepared + "】" : "")
        : st.monsters.length
        ? "怪物 " + st.monsters.map(function (m) { return m.name + "×" + m.count; }).join(", ")
        : "";
  }

  /* ---------------- 控制轮询 ---------------- */
  function applyControl(c) {
    if (!c) return;
    var nextResume = num(c.resumeVersion, resumeVersion);
    if (nextResume < resumeVersion) return;
    var serverRun = !!c.run;
    if (run && !serverRun) {
      pauseEpoch++;
      log("info", "暂停挂机（用户操作）");
    }
    if (serverRun && nextResume > resumeVersion) {
      resumeLocally();
      log("info", "恢复挂机（用户操作）");
    }
    resumeVersion = nextResume;
    run = serverRun;
  }

  function pollControl() {
    if (pollingControl || changingControl) return Promise.resolve();
    pollingControl = true;
    var epoch = controlEpoch;
    return api("/api/control")
      .then(function (c) {
        if (!c || epoch !== controlEpoch) return;
        applyControl(c);
        if (c.reloadPage) reloadOnce("服务端请求刷新");
        else if (num(c.version, version) !== version) return loadConfig();
      })
      .catch(function () {})
      .then(function () { pollingControl = false; });
  }

  /* ---------------- 启动 ---------------- */
  function boot() {
    window.__DYBOT_READY__ = false;
    resetPicked();
    var waited = 0;
    (function waitEgret() {
      var st = stage();
      if (!stageReady(st)) {
        if (waited >= 60000) {
          console.error("[dybot] 等待 egret 舞台超时");
          halted = true;
          return;
        }
        waited += 200;
        setTimeout(waitEgret, 200);
        return;
      }
      ensureOverlay();
      loadConfig().then(function () {
        window.__DYBOT_READY__ = true;
        try {
          if (window.DyBotHostInput && typeof window.DyBotHostInput.gameReady === "function") {
            window.DyBotHostInput.gameReady(ACCT, window.__DYBOT.page);
          }
        } catch (e) {}
        pollControl();
        log("info", "机器人已启动 " + ACCT + " @ " + location.origin);
        setInterval(pollControl, num(settings.controlPollMs, 3000));
        setInterval(flushLogs, num(settings.logFlushMs, 3000));
        setInterval(function () {
          if (lastState && active()) updateOverlay(lastState);
        }, num(settings.overlayUpdateMs, 3000));
        (function loop() {
          var running = active() && farm.enabled !== false;
          var fallback = running ? 800 : 3000;
          var delay = num(running ? settings.loopTickMs : settings.monitorTickMs, fallback);
          setTimeout(function () {
            tick()
              .catch(function () {})
              .then(loop);
          }, delay);
        })();
      });
    })();
  }

  function backgroundTick() {
    var now = Date.now();
    flushLogs();
    if (busy && busySince && now - busySince >= 15000) {
      pauseEpoch++;
      finishTick();
      log("warn", "后台动作链超过 15 秒未完成，已重置并继续");
    }
    if (halted || busy) return { accepted: false, busy: busy };
    tick().catch(function () {}).then(flushLogs);
    return { accepted: true, at: now };
  }

  window.__dybot = {
    state: function () { return lastState; },
    heartbeat: function () { return lastBotHeartbeat; },
    tick: tick,
    backgroundTick: backgroundTick,
    pause: pauseLocally,
    resume: resumeLocally,
    config: function () { return { farm: farm, rules: rules, settings: settings, version: version }; },
    collectTexts: collectTexts,
    revealAndClick: revealAndClick
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
