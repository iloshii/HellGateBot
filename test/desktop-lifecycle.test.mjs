import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function makeDesktop({ openMirror = async (mirror) => mirror, setupWindow, loadPage, ready = true } = {}) {
  const id = "test-account";
  const account = { id, label: "测试账号", enabled: false, headless: true };
  const accounts = new Map([[id, account]]);
  const windows = [];
  const mirrors = [];
  const timers = new Map();
  const hub = { status: "stopped", visible: false, closed: false, url: "http://hub.test" };
  let pageReady = ready;
  let now = 0;
  let timerSequence = 0;
  let options;

  class BrowserWindow extends EventEmitter {
    constructor(config) {
      super();
      this.webContents = new EventEmitter();
      this.title = config.title;
      this.visible = config.show;
      this.reloads = 0;
      this.webContents.executeJavaScript = async () => pageReady;
      this.webContents.reload = () => {
        this.reloads++;
        this.webContents.emit("did-start-loading");
      };
      this.destroyed = false;
      this.game = !!config.webPreferences.partition;
      if (this.game) windows.push(this);
    }
    removeMenu() { if (this.game) setupWindow?.(); }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    getTitle() { return this.title; }
    setTitle(title) { this.title = title; }
    show() { this.visible = true; this.emit("show"); }
    hide() { this.visible = false; this.emit("hide"); }
    destroy() { this.destroyed = true; this.emit("closed"); }
    async loadURL() {
      if (!this.game) return;
      await loadPage?.();
      this.webContents.emit("did-finish-load");
    }
  }

  const app = new EventEmitter();
  let exited = false;
  Object.assign(app, {
    commandLine: { appendSwitch() {} },
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    getPath: () => "fixture",
    exit() { exited = true; }
  });
  Object.assign(hub, {
    accounts: () => Array.from(accounts.values(), (record) => ({ ...record })),
    accountById: (key) => accounts.get(key),
    setStatus(_key, status) { this.status = status; },
    setVisible(_key, visible) { this.visible = visible; },
    log() {},
    async close() { this.closed = true; }
  });
  const modules = {
    electron: { app, BrowserWindow },
    "node:path": path,
    "./hub": { async startHub(opts) { options = opts; return hub; } },
    "./mirror": {
      startMirror() {
        const mirror = { url: "http://mirror.test", closed: false, async close() { this.closed = true; } };
        mirrors.push(mirror);
        return openMirror(mirror);
      }
    }
  };
  runInNewContext(source, {
    require: (name) => modules[name],
    __dirname: ".",
    console: { log() {} },
    process: { platform: "win32", on() {} },
    Date: { now: () => now },
    setTimeout(fn, delay) {
      const timer = ++timerSequence;
      timers.set(timer, { fn, due: now + delay });
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); }
  });
  await flush();

  return {
    account, accounts, hub, id, mirrors, timers, windows,
    control: options.controller,
    reconcile: options.onAccountsChanged,
    setPageReady(value) { pageReady = value; },
    async advance(ms) {
      now += ms;
      for (const [timer, { fn, due }] of timers) {
        if (due > now) continue;
        timers.delete(timer);
        fn();
      }
      await flush();
    },
    async quit() {
      await app.listeners("before-quit")[0]({ preventDefault() {} });
      assert.equal(exited, true);
    }
  };
}

test("桌面游戏页五秒未就绪会刷新，就绪后停止刷新", async () => {
  const app = await makeDesktop({ ready: false });
  app.account.enabled = true;
  await app.control.start(app.id);
  assert.equal(app.hub.status, "starting");

  await app.advance(5000);
  assert.equal(app.windows[0].reloads, 1);
  assert.equal(app.hub.status, "starting");

  app.setPageReady(true);
  app.windows[0].webContents.emit("did-finish-load");
  await flush();
  assert.equal(app.hub.status, "running");
  assert.equal(app.timers.size, 0);
});

function crash(win) {
  win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
}

test("桌面窗口切换无头设置，崩溃后跨窗口限流并忽略旧事件", async () => {
  const app = await makeDesktop();
  app.account.enabled = true;
  await app.control.start(app.id);
  const first = app.windows[0];
  assert.equal(first.isVisible(), false);
  app.account.headless = false;
  app.reconcile();
  assert.equal(first.isVisible(), true);
  assert.equal(app.hub.visible, true);

  crash(first);
  app.reconcile();
  assert.equal(app.windows.length, 1);
  await app.advance(800);
  const replacement = app.windows[1];
  assert.equal(first.isDestroyed(), true);
  assert.equal(app.mirrors[0].closed, true);
  first.emit("hide");
  first.emit("closed");
  first.webContents.emit("did-fail-load", {}, -2, "FAILED", "", true);
  assert.equal(app.hub.visible, true);
  assert.equal(app.hub.status, "running");

  crash(replacement);
  first.webContents.emit("did-finish-load");
  app.reconcile();
  await app.advance(800);
  assert.equal(replacement.isDestroyed(), true);
  assert.equal(app.mirrors[1].closed, true);
  assert.equal(app.hub.status, "error");
  assert.equal(app.windows.length, 2);
});

for (const action of ["stop", "disable", "delete", "restart", "quit"]) {
  test(`桌面 ${action} 取消已排队的崩溃恢复`, async () => {
    const app = await makeDesktop();
    app.account.enabled = true;
    await app.control.start(app.id);
    crash(app.windows[0]);
    assert.equal(app.timers.size, 1);

    if (action === "stop" || action === "disable") app.account.enabled = false;
    if (action === "delete") app.accounts.delete(app.id);
    if (action === "quit") await app.quit();
    else if (action === "stop" || action === "restart") await app.control[action](app.id);
    else app.reconcile();

    assert.equal(app.timers.size, 0);
    await app.advance(800);
    assert.equal(app.windows.length, action === "restart" ? 2 : 1);
    assert.equal(app.mirrors[0].closed, true);
    if (action === "quit") assert.equal(app.hub.closed, true);
  });
}

test("桌面启动等待镜像期间去重，停止可以取消排队的重开", async () => {
  let open;
  const app = await makeDesktop({ openMirror: (mirror) => new Promise((resolve) => {
    open = () => resolve(mirror);
  }) });
  app.account.enabled = true;
  const starting = app.control.start(app.id);
  await app.control.start(app.id);
  assert.equal(app.mirrors.length, 1);
  const restarting = app.control.restart(app.id);
  app.account.enabled = false;
  const stopping = app.control.stop(app.id);
  open();
  await Promise.all([starting, restarting, stopping]);
  assert.equal(app.windows.length, 0);
  assert.equal(app.mirrors.length, 1);
  assert.equal(app.mirrors[0].closed, true);
  assert.equal(app.hub.status, "stopped");
});

test("桌面窗口初始化失败释放窗口和镜像", async () => {
  const app = await makeDesktop({ setupWindow: () => { throw new Error("fixture failure"); } });
  app.account.enabled = true;
  await app.control.start(app.id);
  assert.equal(app.windows[0].isDestroyed(), true);
  assert.equal(app.mirrors[0].closed, true);
  assert.equal(app.hub.visible, false);
  assert.equal(app.hub.status, "error");
});

test("桌面页面加载失败保留窗口并在五秒后自动刷新", async () => {
  const app = await makeDesktop({ loadPage: () => { throw new Error("fixture failure"); }, ready: false });
  app.account.enabled = true;
  await app.control.start(app.id);
  assert.equal(app.windows[0].isDestroyed(), false);
  assert.equal(app.hub.status, "starting");

  await app.advance(5000);

  assert.equal(app.windows[0].reloads, 1);
  assert.equal(app.windows[0].isDestroyed(), false);
});
