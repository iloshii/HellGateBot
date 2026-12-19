"use strict";
/* 每账号一个静态镜像（独立 origin）：游戏文件按需回源代理 + /api/* 转发 hub */
const http = require("node:http");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { isLocalApiRequest } = require("./hub");

const UPSTREAM = "http://dy.dygame.net/h5/";
const HOST = "127.0.0.1";
const TIMEOUT_MS = 15000;
const NOT_FOUND_TTL = 10 * 60 * 1000;

const BOT_API = new Set([
  "GET /api/config",
  "GET /api/control",
  "POST /api/state",
  "POST /api/log",
  "POST /api/self/control",
  "PUT /api/dungeon/learned"
]);

/* 每个进程首次强制回源，其余永久缓存 */
const FORCE_FRESH = new Set([
  "index.html",
  "manifest.json",
  "resource/default.res.json",
  "resource/config/serverCfg.json"
]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".css": "text/css; charset=utf-8",
  ".txt": "text/plain; charset=utf-8"
};

function mimeOf(p) {
  return MIME[path.extname(p).toLowerCase()] || "application/octet-stream";
}

function startMirror(opts) {
  const account = opts.account;
  const hubUrl = opts.hubUrl;
  const cacheDir = opts.cacheDir;
  const botDir = opts.botDir;

  const fresh = new Set();
  const notFound = new Map();
  const inflight = new Map();

  fs.mkdirSync(cacheDir, { recursive: true });

  function safeRel(rawPath) {
    let rel = rawPath.replace(/^\/+/, "");
    try {
      rel = decodeURIComponent(rel);
    } catch {}
    if (!rel || rel.includes("\0")) return null;
    const full = path.resolve(cacheDir, rel);
    const root = path.resolve(cacheDir);
    if (full !== root && !full.startsWith(root + path.sep)) return null;
    return rel.split(path.sep).join("/");
  }

  async function fetchUpstream(rel) {
    const url = UPSTREAM + rel.split("/").map(encodeURIComponent).join("/");
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404) return { status: 404, body: null };
    if (!res.ok) throw new Error("upstream " + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: 200, body: buf };
  }

  async function ensureCached(rel) {
    const target = path.join(cacheDir, rel);
    const mustRefresh = FORCE_FRESH.has(rel) && !fresh.has(rel);
    if (!mustRefresh) {
      try {
        const buf = await fsp.readFile(target);
        return { status: 200, body: buf }; // 缓存命中
      } catch {}
    }
    if (inflight.has(rel)) return inflight.get(rel);
    const job = (async () => {
      const r = await fetchUpstream(rel);
      if (r.status === 404) {
        notFound.set(rel, Date.now());
        return r;
      }
      await fsp.mkdir(path.dirname(target), { recursive: true });
      /* 同进程多账号镜像会同时回源同一个共享缓存文件；tmp 名必须唯一，否则互相覆盖改名失败 */
      const tmp = target + "." + process.pid + "." + Math.random().toString(36).slice(2, 8) + ".tmp";
      await fsp.writeFile(tmp, r.body);
      await fsp.rename(tmp, target);
      fresh.add(rel);
      return r;
    })();
    inflight.set(rel, job);
    try {
      return await job;
    } finally {
      inflight.delete(rel);
    }
  }

  function injectIndex(html) {
    const meta = { acct: account.id, label: account.label };
    const tag =
      "<script>window.__DYBOT=" + JSON.stringify(meta) + ";</script>" +
      '<script src="/bot/parse.js"></script>' +
      '<script src="/bot/dungeons.js"></script>' +
      '<script src="/bot/core.js"></script>';
    if (html.includes("</body>")) return html.replace("</body>", tag + "</body>");
    return html + tag;
  }

  async function serveAsset(res, rel) {
    const nf = notFound.get(rel);
    if (nf && Date.now() - nf < NOT_FOUND_TTL) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("mirror: not found (cached) " + rel);
    }
    let r;
    try {
      r = await ensureCached(rel);
    } catch (e) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      return res.end("mirror: 回源失败 " + rel + "\n" + e.message);
    }
    if (r.status === 404) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("mirror: 404 " + rel);
    }
    let body = r.body;
    let type = mimeOf(rel);
    if (rel === "index.html") {
      body = Buffer.from(injectIndex(body.toString("utf8")));
      type = MIME[".html"];
    }
    res.writeHead(200, {
      "content-type": type,
      "content-length": body.length,
      "cache-control": rel === "index.html" ? "no-store" : "public, max-age=86400"
    });
    res.end(body);
  }

  function proxyApi(req, res, pathname) {
    return new Promise((resolve) => {
      const target = new URL(hubUrl);
      const headers = { "x-account": account.id };
      for (const name of ["content-type", "content-length"]) {
        if (req.headers[name] !== undefined) headers[name] = req.headers[name];
      }
      const preq = http.request(
        {
          host: target.hostname,
          port: target.port,
          path: pathname,
          method: req.method,
          headers
        },
        (pres) => {
          res.writeHead(pres.statusCode || 502, pres.headers);
          pres.pipe(res);
          pres.on("end", resolve);
          pres.on("error", resolve);
        }
      );
      preq.on("error", (e) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "hub unreachable: " + e.message }));
        } else {
          res.end();
        }
        resolve();
      });
      req.pipe(preq);
    });
  }

  async function serveBotFile(res, name) {
    if (!/^[a-z0-9_.-]+\.js$/i.test(name)) {
      res.writeHead(404);
      return res.end();
    }
    try {
      const buf = await fsp.readFile(path.join(botDir, "bot", name));
      res.writeHead(200, {
        "content-type": MIME[".js"],
        "content-length": buf.length,
        "cache-control": "no-store"
      });
      res.end(buf);
    } catch {
      res.writeHead(404);
      res.end("mirror: bot file missing " + name);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://" + HOST);
      const p = url.pathname;

      if (p === "/api" || p.startsWith("/api/")) {
        if (!isLocalApiRequest(req) || !BOT_API.has(req.method + " " + req.url.split("?", 1)[0])) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          return res.end(JSON.stringify({ error: "forbidden" }));
        }
        await proxyApi(req, res, p);
        return;
      }
      if (p === "/bot/parse.js" || p === "/bot/core.js" || p === "/bot/dungeons.js") {
        return serveBotFile(res, p.slice("/bot/".length));
      }
      if (p.startsWith("/bot/")) {
        res.writeHead(404);
        return res.end();
      }
      const rel = safeRel(p === "/" || p === "" ? "index.html" : p);
      if (!rel) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        return res.end("bad path");
      }
      return serveAsset(res, rel);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("mirror error: " + e.message);
      } else {
        res.end();
      }
    }
  });

  return new Promise((resolve) => {
    server.listen(0, HOST, () => {
      const port = server.address().port;
      resolve({
        url: "http://" + HOST + ":" + port,
        port,
        close() {
          return new Promise((r) => {
            server.close(() => r());
            setTimeout(() => r(), 1500);
          });
        }
      });
    });
  });
}

module.exports = { startMirror, MIME, FORCE_FRESH };
