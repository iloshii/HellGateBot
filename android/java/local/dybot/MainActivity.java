package local.dybot;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.Charset;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.UUID;

/**
 * 安卓宿主：仪表盘（WebView，本地资产）+ 每个账号一个游戏 WebView。
 * 机器人逻辑完全复用 bot/parse.js 与 bot/core.js；
 * hub 逻辑在 assets/hub.js（localStorage 存储），两边通过 JS 桥互相调用。
 */
public class MainActivity extends Activity {

    static final String ASSET_ORIGIN = "https://appassets.androidplatform.net";
    static final Charset UTF8 = Charset.forName("UTF-8");
    static final int CHOOSE_FILE = 1;

    final Map<String, WebView> games = new HashMap<String, WebView>();
    final Map<String, String> labels = new HashMap<String, String>();
    final Map<String, Object> starting = new HashMap<String, Object>();
    final Map<String, GameBridge> pendingRpc = new HashMap<String, GameBridge>();

    FrameLayout root;
    WebView dash;
    ValueCallback<Uri[]> fileSelection;
    String front;
    volatile String serverCfgJson = null;

    String parseJs;
    String coreJs;
    String bridgeJs;
    String dungeonJs;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        root = new FrameLayout(this);
        setContentView(root);

        parseJs = readAsset("bot/parse.js");
        coreJs = readAsset("bot/core.js");
        dungeonJs = readAsset("bot/dungeons.js");
        bridgeJs = readAsset("bridge.js");

        dash = newWebView();
        dash.addJavascriptInterface(new HubBridge(), "DyBotNative");
        dash.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileSelection != null) {
                    callback.onReceiveValue(null);
                    return true;
                }
                fileSelection = callback;
                try {
                    startActivityForResult(params.createIntent(), CHOOSE_FILE);
                } catch (ActivityNotFoundException e) {
                    finishFileSelection(null);
                }
                return true;
            }
        });
        dash.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
                String url = req.getUrl().toString();
                String prefix = ASSET_ORIGIN + "/assets/";
                if (!url.startsWith(prefix)) return null;
                String path = url.substring(prefix.length());
                int q = path.indexOf('?');
                if (q >= 0) path = path.substring(0, q);
                try {
                    InputStream in = getAssets().open(path);
                    return new WebResourceResponse(mimeOf(path), "utf-8", in);
                } catch (Exception e) {
                    return new WebResourceResponse("text/plain", "utf-8", null);
                }
            }
        });
        root.addView(dash, new FrameLayout.LayoutParams(-1, -1));
        dash.loadUrl(ASSET_ORIGIN + "/assets/dashboard.html");

        new Thread(new Runnable() {
            public void run() {
                serverCfgJson = httpGet("http://dy.dygame.net/h5/resource/config/serverCfg.json");
            }
        }).start();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == CHOOSE_FILE) {
            finishFileSelection(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
        }
    }

    void finishFileSelection(Uri[] files) {
        ValueCallback<Uri[]> callback = fileSelection;
        fileSelection = null;
        if (callback != null) callback.onReceiveValue(files);
    }

    /* ---------------- 仪表盘桥 ---------------- */

    class HubBridge {
        @JavascriptInterface
        public void startGame(String json) {
            final JSONObject cfg;
            try { cfg = new JSONObject(json); } catch (Exception e) { return; }
            runOnUiThread(new Runnable() {
                public void run() { startGameView(cfg); }
            });
        }

        @JavascriptInterface
        public void stopGame(String id) {
            final String acct = id;
            runOnUiThread(new Runnable() {
                public void run() {
                    starting.remove(acct);
                    WebView v = games.remove(acct);
                    labels.remove(acct);
                    if (v != null) {
                        clearRequests(v);
                        root.removeView(v);
                        v.destroy();
                    }
                    if (acct.equals(front)) front = null;
                    hideAllViews();
                    hubStatus(acct, "stopped");
                }
            });
        }

        @JavascriptInterface
        public void showGame(String id) {
            final String acct = id;
            runOnUiThread(new Runnable() {
                public void run() {
                    WebView v = games.get(acct);
                    if (v == null) return;
                    front = acct;
                    dash.setVisibility(View.GONE);
                    for (Map.Entry<String, WebView> e : games.entrySet()) {
                        e.getValue().setVisibility(e.getKey().equals(acct) ? View.VISIBLE : View.GONE);
                    }
                }
            });
        }

        @JavascriptInterface
        public void hideAll() {
            runOnUiThread(new Runnable() {
                public void run() {
                    front = null;
                    hideAllViews();
                }
            });
        }

        @JavascriptInterface
        public String serverCfg() {
            return serverCfgJson;
        }

        @JavascriptInterface
        public String passportServers(String url) {
            return passportServerList(url).toString();
        }

        @JavascriptInterface
        public String resolvePassport(String requestJson) {
            try {
                JSONObject request = new JSONObject(requestJson);
                JSONObject resolved = MainActivity.this.resolvePassport(request.optString("url"), request.optString("serverName"));
                return resolved == null ? null : resolved.toString();
            } catch (Exception e) {
                return null;
            }
        }

        @JavascriptInterface
        public void hubReply(String id, String ok, String json) {
            runOnUiThread(new Runnable() {
                public void run() { replyGame(id, "true".equals(ok), json); }
            });
        }
    }

    void clearRequests(WebView owner) {
        Iterator<GameBridge> requests = pendingRpc.values().iterator();
        while (requests.hasNext()) {
            if (requests.next().owner == owner) requests.remove();
        }
    }

    void replyGame(String id, boolean ok, String payload) {
        GameBridge bridge = pendingRpc.remove(id);
        if (bridge == null || !bridge.isCurrent() || !bridge.ownsRequest(id)) return;
        String js = "window.__DYBOT&&window.__DYBOT.page===" + JSONObject.quote(bridge.page)
                + "&&window.__dybotReply&&window.__dybotReply(" + JSONObject.quote(id) + "," + ok + ","
                + (payload == null ? "null" : JSONObject.quote(payload)) + ")";
        bridge.owner.evaluateJavascript(js, null);
    }

    /* ---------------- 游戏 WebView ---------------- */

    void startGameView(final JSONObject cfg) {
        final String acct = cfg.optString("id");
        if (acct.length() == 0) return;
        if (games.containsKey(acct)) {
            hubStatus(acct, "running");
            return;
        }
        if (starting.containsKey(acct)) return;
        /* 通行证链接（...cardh.php?...action=passport）：uid 在返回页里，先拉一次再开 */
        final String raw = cfg.optString("url", "");
        if (raw != null && raw.startsWith("http") && (raw.contains("action=passport") || raw.contains("cardh.php") || raw.contains("card.php"))) {
            final Object request = new Object();
            starting.put(acct, request);
            hubStatus(acct, "starting");
            new Thread(new Runnable() {
                public void run() {
                    JSONObject merged = cfg;
                    try {
                        JSONObject p = resolvePassport(raw, cfg.optString("serverName"));
                        if (p != null) {
                            merged = new JSONObject(cfg.toString());
                            merged.put("uid", p.optString("uid"));
                            merged.put("pwd", p.optString("pwd"));
                            merged.put("ser", p.optString("ser"));
                        }
                    } catch (Exception ignored) { }
                    final JSONObject mc = merged;
                    runOnUiThread(new Runnable() {
                        public void run() {
                            if (starting.get(acct) != request) return;
                            starting.remove(acct);
                            startGameViewNow(mc);
                        }
                    });
                }
            }).start();
            return;
        }
        startGameViewNow(cfg);
    }

    org.json.JSONArray passportServerList(String link) {
        org.json.JSONArray result = new org.json.JSONArray();
        try {
            String html = httpGet(link);
            if (html == null) return result;
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?is)<a\\b[^>]*href\\s*=\\s*([^\\s>]+)[^>]*>(.*?)</a>").matcher(html);
            while (m.find()) {
                String href = cleanHref(m.group(1));
                if (!href.contains("_ser=") || !(href.contains("index.html") || href.contains("game_url="))) continue;
                String name = serverLabel(m.group(2).replaceAll("(?is)<[^>]*>", "").replace("&nbsp;", " "));
                if (name.length() == 0) continue;
                JSONObject item = new JSONObject();
                item.put("name", name);
                result.put(item);
            }
        } catch (Exception e) {
            return result;
        }
        return result;
    }

    String serverLabel(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.startsWith("地狱之门[") || value.startsWith("地狱之门【")) value = value.substring(5);
        return value.replaceAll("[】\\]]$", "").trim();
    }

    String cleanHref(String raw) {
        String value = raw == null ? "" : raw.replace("&amp;", "&");
        if (value.length() >= 2 && (value.charAt(0) == 39 || value.charAt(0) == 34)) {
            value = value.substring(1, value.length() - 1);
        }
        return value;
    }

    JSONObject resolvePassport(String link, String serverName) {
        try {
            String html = httpGet(link);
            if (html == null) return null;
            String wanted = normalizeServerLabel(serverName);
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?is)<a\\b[^>]*href\\s*=\\s*([^\\s>]+)[^>]*>(.*?)</a>").matcher(html);
            String selectedHref = null;
            while (m.find()) {
                String href = cleanHref(m.group(1));
                if (!href.contains("_ser=") || !(href.contains("index.html") || href.contains("game_url="))) continue;
                String label = normalizeServerLabel(m.group(2).replaceAll("(?is)<[^>]*>", "").replace("&nbsp;", " "));
                if (wanted.length() == 0 || label.contains(wanted)) {
                    selectedHref = new java.net.URL(new java.net.URL(link), href).toString();
                    break;
                }
            }
            if (selectedHref == null) return null;
            if (selectedHref.contains("action=login_game")) {
                String loginPage = httpGet(selectedHref);
                if (loginPage == null) return null;
                java.util.regex.Matcher redirect = java.util.regex.Pattern.compile("top\\.location\\.href\\s*=\\s*([^;]+)").matcher(loginPage);
                if (!redirect.find()) return null;
                selectedHref = cleanHref(redirect.group(1).trim());
            }
            android.net.Uri query = android.net.Uri.parse(selectedHref);
            JSONObject result = new JSONObject();
            result.put("uid", query.getQueryParameter("_uid"));
            result.put("pwd", query.getQueryParameter("_pwd"));
            result.put("ser", query.getQueryParameter("_ser"));
            return result;
        } catch (Exception e) {
            return null;
        }
    }

    String normalizeServerLabel(String value) {
        return value == null ? "" : value.replaceAll("服务器|区服|区|地狱之门|[\\s【】\\[\\]]", "");
    }

    void startGameViewNow(JSONObject cfg) {
        final String acct = cfg.optString("id");
        if (acct.length() == 0) return;
        if (games.containsKey(acct)) {
            hubStatus(acct, "running");
            return;
        }
        String label = cfg.optString("label", acct);
        labels.put(acct, label);
        hubStatus(acct, "starting");

        final WebView v = newWebView();
        GameBridge bridge = new GameBridge(acct, v);
        v.addJavascriptInterface(bridge, "DyBotHostInput");
        v.setWebViewClient(new GameClient(bridge));
        games.put(acct, v);
        root.addView(v, new FrameLayout.LayoutParams(-1, -1));
        v.setVisibility(View.GONE);

        StringBuilder q = new StringBuilder();
        String uid = cfg.optString("uid", "");
        String pwd = cfg.optString("pwd", "");
        String ser = cfg.optString("ser", "");
        if (uid.length() > 0) q.append("&_uid=").append(enc(uid));
        if (pwd.length() > 0) q.append("&_pwd=").append(enc(pwd));
        if (ser.length() == 0) ser = "ser21";
        q.append("&_ser=").append(enc(ser));
        String url = "http://dy.dygame.net/h5/index.html?" + q.substring(1);
        v.loadUrl(url);
    }

    class GameClient extends WebViewClient {
        final GameBridge bridge;
        boolean failed;

        GameClient(GameBridge bridge) { this.bridge = bridge; }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (!bridge.isCurrent()) return;
            failed = false;
            bridge.clearPage();
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (!bridge.isCurrent() || failed || bridge.page != null || !url.equals(view.getUrl())) return;
            Uri uri = Uri.parse(url);
            String scheme = uri.getScheme();
            String path = uri.getPath();
            if (!("http".equals(scheme) || "https".equals(scheme)) || !"dy.dygame.net".equals(uri.getHost())
                    || uri.getPort() != -1 || !("/h5/".equals(path) || "/h5/index.html".equals(path))) return;
            String acct = bridge.acct;
            bridge.page = UUID.randomUUID().toString();
            String guard = "if(location.origin===" + JSONObject.quote(scheme + "://dy.dygame.net")
                    + "&&location.pathname===" + JSONObject.quote(path) + "){\n";
            String meta = "window.__DYBOT={acct:" + JSONObject.quote(acct)
                    + ",label:" + JSONObject.quote(labels.get(acct))
                    + ",page:" + JSONObject.quote(bridge.page) + "};";
            view.evaluateJavascript(guard + meta + "\n" + bridgeJs + "\n" + parseJs + "\n" + dungeonJs + "\n" + coreJs + "\n}", null);
            hubStatus(acct, "running");
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest req, android.webkit.WebResourceError err) {
            if (bridge.isCurrent() && req != null && req.isForMainFrame()) {
                failed = true;
                bridge.clearPage();
                hubStatus(bridge.acct, "error");
            }
        }
    }

    class GameBridge {
        final String acct;
        final WebView owner;
        String page;

        GameBridge(String acct, WebView owner) {
            this.acct = acct;
            this.owner = owner;
        }

        boolean isCurrent() { return games.get(acct) == owner; }
        boolean ownsRequest(String id) { return page != null && id != null && id.startsWith(page + ":"); }

        void clearPage() {
            page = null;
            clearRequests(owner);
        }

        /** 机器人页调用的 RPC：转给仪表盘里的 hub 处理，结果回到 __dybotReply */
        @JavascriptInterface
        public void rpc(String sourcePage, String method, String path, String body, String id) {
            runOnUiThread(new Runnable() {
                public void run() {
                    if (!isCurrent() || !ownsRequest(id) || !page.equals(sourcePage) || pendingRpc.containsKey(id)) return;
                    pendingRpc.put(id, GameBridge.this);
                    String msg = "{\"acct\":" + JSONObject.quote(acct)
                            + ",\"method\":" + JSONObject.quote(method)
                            + ",\"path\":" + JSONObject.quote(path)
                            + ",\"body\":" + (body == null ? "null" : JSONObject.quote(body))
                            + ",\"id\":" + JSONObject.quote(id) + "}";
                    String js = "(function(){if(!window.__hubRpc)return false;window.__hubRpc(" + msg + ");return true;})()";
                    if (dash == null) {
                        replyGame(id, false, "{\"error\":\"hub unavailable\"}");
                        return;
                    }
                    dash.evaluateJavascript(js, new ValueCallback<String>() {
                        @Override public void onReceiveValue(String result) {
                            if (!"true".equals(result)) replyGame(id, false, "{\"error\":\"hub unavailable\"}");
                        }
                    });
                }
            });
        }
    }

    /* ---------------- 工具 ---------------- */

    void hubStatus(String acct, String status) {
        final String js = "window.__hubStatus&&window.__hubStatus("
                + JSONObject.quote(acct) + "," + JSONObject.quote(status) + ")";
        runOnUiThread(new Runnable() {
            public void run() {
                if (dash != null) dash.evaluateJavascript(js, null);
            }
        });
    }

    void hideAllViews() {
        dash.setVisibility(View.VISIBLE);
        for (WebView v : games.values()) v.setVisibility(View.GONE);
    }

    @SuppressLint("SetJavaScriptEnabled")
    WebView newWebView() {
        WebView w = new WebView(this);
        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setAllowFileAccess(false);
        w.setBackgroundColor(Color.BLACK);
        return w;
    }

    String readAsset(String path) {
        try {
            InputStream in = getAssets().open(path);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            in.close();
            return new String(out.toByteArray(), UTF8);
        } catch (Exception e) {
            return "";
        }
    }

    static String mimeOf(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js")) return "application/javascript";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".png")) return "image/png";
        return "application/octet-stream";
    }

    static String enc(String s) {
        try { return URLEncoder.encode(s == null ? "" : s, "UTF-8"); } catch (Exception e) { return ""; }
    }

    static String httpGet(String url) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(8000);
            c.setReadTimeout(10000);
            InputStream in = c.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            in.close();
            return new String(out.toByteArray(), UTF8);
        } catch (Exception e) {
            return null;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    @Override
    public void onBackPressed() {
        if (front != null) {
            front = null;
            hideAllViews();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        finishFileSelection(null);
        starting.clear();
        pendingRpc.clear();
        for (WebView v : games.values()) {
            root.removeView(v);
            v.destroy();
        }
        games.clear();
        if (dash != null) {
            root.removeView(dash);
            dash.destroy();
            dash = null;
        }
        super.onDestroy();
    }
}
