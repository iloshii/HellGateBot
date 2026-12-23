"use strict";
/* Electron 主进程：账号生命周期（窗口/镜像/崩溃重建）、退出清理 */
const { app, BrowserWindow, dialog } = require("electron");
const path = require("node:path");
const { startHub } = require("./hub");
const { startMirror } = require("./mirror");

app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-unsafe-swiftshader");

const lifecycles = new Map();
const REBUILD_COOLDOWN = 60000;
const PAGE_READY_TIMEOUT = 5000;
const PAGE_READY_RETRIES = 3;
let hub = null;
let dashboardWin = null;
let quitting = false;

const userData = () => app.getPath("userData");
const cacheDir = () => path.join(userData(), "cache");

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (dashboardWin && !dashboardWin.isDestroyed()) {
      dashboardWin.show();
      dashboardWin.focus();
    }
  });
  app.whenReady().then(boot);
}

async function boot() {
  hub = await startHub({
    dataDir: userData(),
    dashboardPath: path.join(__dirname, "dashboard.html"),
    controller: { start: startAccount, stop: stopAccount, restart, show, hide, focus },
    onAccountsChanged: () => reconcile()
  });
  if (quitting) {
    await hub.close();
    return;
  }
  console.log("[hub] " + hub.url + "  dataDir=" + userData());
  /* 启动时全部账号保持停止，由用户手动点启动 */
  if (typeof hub.stopAllOnStartup === "function") hub.stopAllOnStartup();
  createDashboard();
  reconcile();
}

function createDashboard() {
  dashboardWin = new BrowserWindow({
    width: 1000,
    height: 720,
    title: "地狱之门挂机控制台",
    backgroundColor: "#0f1115",
    /* 被游戏窗口遮挡/最小化时仍按 1s 轮询，避免面板冻结到切账号才刷新 */
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  dashboardWin.removeMenu();
  dashboardWin.loadURL(hub.url + "/dashboard.html");
  dashboardWin.on("closed", () => {
    dashboardWin = null;
  });
}

function createGameWindow(account) {
  return new BrowserWindow({
    show: !account.headless,
    width: 560,
    height: 1000,
    title: "地狱之门 · " + account.label,
    backgroundColor: "#000000",
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      partition: "persist:dybot-" + account.id
    }
  });
}

function cancelRecovery(state) {
  clearTimeout(state.recovery);
  state.recovery = null;
}

function closeSession(id, state) {
  const sess = state.session;
  if (!sess) return state.closing;
  clearTimeout(sess.loadWatchdog);
  sess.loadWatchdog = null;
  state.session = null;
  if (hub.accountById(id)) hub.setVisible(id, false);
  if (sess.mirror) {
    const closing = sess.mirror.then((mirror) => mirror.close()).catch(() => {});
    state.closing = closing;
    void closing.then(() => {
      if (state.closing !== closing) return;
      state.closing = null;
      if (!hub.accountById(id)) lifecycles.delete(id);
    });
  }
  try {
    if (sess.win && !sess.win.isDestroyed()) sess.win.destroy();
  } catch {}
  return state.closing;
}

async function startAccount(id) {
  let account = hub?.accountById(id);
  if (quitting || !account?.enabled) return;
  let state = lifecycles.get(id);
  if (!state) {
    state = { session: null, closing: null, recovery: null, lastRebuild: -Infinity };
    lifecycles.set(id, state);
  }
  if (state.session) return;
  cancelRecovery(state);

  // 等待镜像前先占位，防止并发启动创建两个窗口。
  const sess = { win: null, mirror: null, headless: account.headless, loadWatchdog: null, readyPoll: null };
  state.session = sess;
  const isCurrent = () => state.session === sess && !quitting;
  const fail = (message) => {
    if (!isCurrent()) return;
    hub.setStatus(id, "error");
    hub.log(id, "error", message);
    return closeSession(id, state);
  };
  hub.setStatus(id, "starting");

  try {
    if (state.closing) {
      await state.closing;
      if (!isCurrent()) return;
      account = hub.accountById(id);
      if (!account?.enabled) return stopAccount(id);
    }
    sess.mirror = startMirror({ account, hubUrl: hub.url, cacheDir: cacheDir(), botDir: __dirname });
    const mirror = await sess.mirror;
    if (!isCurrent()) return;
    account = hub.accountById(id);
    if (!account?.enabled) return stopAccount(id);

    const win = (sess.win = createGameWindow(account));
    sess.headless = account.headless;
    win.removeMenu();
    /* 页面 title 会覆盖窗口标题，保留可辨识的账号名 */
    win.on("page-title-updated", (e) => e.preventDefault());
    hub.setVisible(id, !account.headless);

    let refreshes = 0;
    const cancelPageWatch = () => {
      clearTimeout(sess.loadWatchdog);
      clearTimeout(sess.readyPoll);
      sess.loadWatchdog = null;
      sess.readyPoll = null;
    };
    const markReady = () => {
      if (!isCurrent()) return;
      cancelPageWatch();
      refreshes = 0;
      hub.setStatus(id, "running");
      hub.log(id, "info", "游戏页面就绪 " + mirror.url);
    };
    const retryPage = () => {
      if (!isCurrent()) return;
      if (refreshes >= PAGE_READY_RETRIES) {
        cancelPageWatch();
        hub.setStatus(id, "error");
        hub.log(id, "error", "游戏页面连续 3 次刷新后仍未就绪，请检查网络");
        return;
      }
      refreshes++;
      hub.setStatus(id, "starting");
      hub.log(id, "warn", "游戏页面 5 秒未就绪，自动刷新（第 " + refreshes + "/" + PAGE_READY_RETRIES + " 次）");
      win.webContents.reload();
      armPageWatch();
    };
    const inspectReady = (onTimeout) => {
      if (!isCurrent() || win.isDestroyed()) return;
      Promise.resolve(win.webContents.executeJavaScript("window.__DYBOT_READY__ === true"))
        .then((ready) => {
          if (!isCurrent()) return;
          if (ready) markReady();
          else if (onTimeout) retryPage();
        })
        .catch(() => { if (onTimeout) retryPage(); });
    };
    const armPageWatch = () => {
      cancelPageWatch();
      sess.loadWatchdog = setTimeout(() => {
        sess.loadWatchdog = null;
        inspectReady(true);
      }, PAGE_READY_TIMEOUT);
    };

    win.webContents.on("did-start-loading", armPageWatch);
    win.webContents.on("did-fail-load", (_e, code, desc, _url, isMainFrame) => {
      if (!isCurrent() || !isMainFrame || code === -3) return;
      hub.setStatus(id, "starting");
      hub.log(id, "warn", "游戏页面加载失败，将自动重试: " + code + " " + desc);
      if (sess.loadWatchdog == null) armPageWatch();
    });
    const pollPageReady = () => {
      if (!isCurrent() || sess.loadWatchdog == null) return;
      inspectReady(false);
      sess.readyPoll = setTimeout(pollPageReady, 250);
    };
    win.webContents.on("did-finish-load", pollPageReady);
    win.webContents.on("render-process-gone", (_e, details) => {
      if (!isCurrent()) return;
      void fail("渲染进程崩溃: " + details?.reason);
      if (quitting || !hub.accountById(id)?.enabled) return;
      const now = Date.now();
      if (now - state.lastRebuild < REBUILD_COOLDOWN) {
        hub.log(id, "warn", "60 秒内已重建过，放弃自动恢复");
        return;
      }
      state.lastRebuild = now;
      const recovery = setTimeout(() => {
        if (state.recovery !== recovery) return;
        state.recovery = null;
        void startAccount(id);
      }, 800);
      state.recovery = recovery;
    });
    win.on("closed", () => {
      if (isCurrent()) void stopAccount(id);
    });
    win.on("show", () => {
      if (isCurrent()) hub.setVisible(id, true);
    });
    win.on("hide", () => {
      if (isCurrent()) hub.setVisible(id, false);
    });

    const qs = [];
    if (account.uid) qs.push("_uid=" + encodeURIComponent(account.uid));
    if (account.pwd) qs.push("_pwd=" + encodeURIComponent(account.pwd));
    if (account.ser) qs.push("_ser=" + encodeURIComponent(account.ser));
    const q = qs.length ? "?" + qs.join("&") : "";
    armPageWatch();
    await win.loadURL(mirror.url + q).catch((e) => {
      if (isCurrent()) hub.log(id, "warn", "加载游戏页面失败，将自动重试: " + (e.code || e.name));
    });
  } catch (e) {
    await fail("启动游戏失败: " + e.message);
  }
}

function stopAccount(id) {
  const state = lifecycles.get(id);
  if (!state) return;
  cancelRecovery(state);
  hub.setStatus(id, "stopped");
  return closeSession(id, state);
}

function restart(id) {
  return Promise.all([stopAccount(id), startAccount(id)]);
}

function show(id) {
  const win = lifecycles.get(id)?.session?.win;
  if (win && !win.isDestroyed()) win.show();
  hub.setVisible(id, !!(win && !win.isDestroyed() && win.isVisible()));
}

function hide(id) {
  const win = lifecycles.get(id)?.session?.win;
  if (win && !win.isDestroyed()) win.hide();
  hub.setVisible(id, false);
}

function focus(id) {
  const win = lifecycles.get(id)?.session?.win;
  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
    hub.setVisible(id, true);
  }
}

function reconcile() {
  if (!hub || quitting) return;
  for (const id of lifecycles.keys()) {
    if (!hub.accountById(id) && !stopAccount(id)) lifecycles.delete(id);
  }
  for (const a of hub.accounts()) {
    const state = lifecycles.get(a.id);
    const sess = state?.session;
    if (!a.enabled) {
      if (sess || state?.recovery != null) void stopAccount(a.id);
    } else if (!sess) {
      if (state?.recovery == null && Date.now() - (state?.lastRebuild ?? -Infinity) >= REBUILD_COOLDOWN) {
        void startAccount(a.id);
      }
    } else if (sess.win && !sess.win.isDestroyed()) {
      /* 只在「无头」选项本身变化时改可见性，否则手动点「显示」会被下次配置刷新再藏起来 */
      if (a.headless !== sess.headless) {
        sess.headless = a.headless;
        if (a.headless) sess.win.hide();
        else sess.win.show();
        hub.setVisible(a.id, !a.headless);
      }
      if (sess.win.getTitle() !== "地狱之门 · " + a.label) sess.win.setTitle("地狱之门 · " + a.label);
    }
  }
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", async (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  try {
    await Promise.all(Array.from(lifecycles.keys(), stopAccount));
    if (hub) await hub.close();
  } catch {}
  app.exit(0);
});

process.on("uncaughtException", (err) => {
  try {
    if (hub) hub.log("system", "error", "主进程异常: " + err.message);
  } catch {}
  const text = err && err.stack ? err.stack : String(err);
  if (app.isReady()) dialog.showErrorBox("主进程异常", text);
});
