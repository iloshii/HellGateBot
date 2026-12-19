/* 游戏页里的传输层：把机器人的 fetch('/api/...') 换成原生桥 → 仪表盘里的 hub。
   由安卓宿主在页面加载后注入，桌面端不会加载这个文件。 */
(function () {
  "use strict";
  var page = window.__DYBOT.page;
  var pending = Object.create(null);
  var seq = 0;
  var closed = false;

  window.addEventListener("pagehide", function () {
    closed = true;
    Object.keys(pending).forEach(function (id) {
      pending[id].reject(new Error("game page closed"));
      delete pending[id];
    });
  }, { once: true });

  window.__dybotReply = function (id, ok, json) {
    var p = pending[id];
    if (!p) return;
    delete pending[id];
    try {
      var data = json ? JSON.parse(json) : null;
      if (ok) p.resolve(data);
      else p.reject(new Error((data && data.error) || "rpc failed"));
    } catch (e) {
      p.reject(e);
    }
  };

  function call(method, path, body) {
    return new Promise(function (resolve, reject) {
      if (closed) {
        reject(new Error("game page closed"));
        return;
      }
      var id = page + ":" + ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      try {
        window.DyBotHostInput.rpc(
          page,
          String(method || "GET").toUpperCase(),
          path,
          body === undefined || body === null ? null : JSON.stringify(body),
          id
        );
      } catch (e) {
        delete pending[id];
        reject(e);
      }
    });
  }

  window.DyBotHost = {
    api: function (_acct, path, opts) {
      opts = opts || {};
      return call(opts.method || "GET", path, opts.body);
    }
  };
})();
