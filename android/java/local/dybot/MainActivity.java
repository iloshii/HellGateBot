package local.dybot;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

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
    static final int REQ_OVERLAY = 2;
    static final int REQ_NOTIFY = 3;
    static final int REQ_BATTERY = 4;
    static final int BACKGROUND_PROBE_TIMEOUT_MS = 8000;
    static final int OVERLAY_TICK_MS = 3000;
    static final int BACKGROUND_HEARTBEAT_TIMEOUT_MS = 15000;
    static final int RPC_TIMEOUT_MS = 8000;
    static final String PREFS = "dybot_prefs";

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

    OverlayController overlay;
    Handler uiHandler;
    JSONObject lastOverlayData;
    boolean tickerRunning = false;
    boolean destroyed = false;
    boolean overlayFlow = false;
    boolean awaitingOverlayReturn = false;
    boolean overlayDialogOpen = false;
    boolean missedOverlayOnBackground = false;
    boolean fileChooserFlow = false;
    boolean notificationPermissionAsked = false;

    boolean appForeground = true;
    boolean overlayDataPending = false;
    boolean overlayRecoveryPending = false;
    int overlayDataRequest = 0;
    final Runnable overlayTicker = new Runnable() {
        @Override
        public void run() {
            if (destroyed) {
                tickerRunning = false;
                return;
            }
            if (appForeground) {
                tickerRunning = false;
                return;
            }
            pumpGameWebViews();
            fetchOverlayData();
            boolean keep = (overlay != null && overlay.isShowing()) || BotService.isRunning()
                || !games.isEmpty() || !starting.isEmpty();
            if (keep) {
                if (uiHandler != null) uiHandler.postDelayed(this, OVERLAY_TICK_MS);
            } else {
                tickerRunning = false;
            }
        }
    };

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

        createDashboard();

        new Thread(new Runnable() {
            public void run() {
                serverCfgJson = httpGet("http://dy.dygame.net/h5/resource/config/serverCfg.json");
            }
        }).start();

        uiHandler = new Handler(Looper.getMainLooper());
        overlay = new OverlayController(this);
        maybeAskOverlayPermission();
    }

    @SuppressLint("SetJavaScriptEnabled")
    void createDashboard() {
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
                fileChooserFlow = true;
                try {
                    startActivityForResult(params.createIntent(), CHOOSE_FILE);
                } catch (ActivityNotFoundException e) {
                    finishFileSelection(null);
                }
                return true;
            }
        });
        dash.setWebViewClient(new DashboardClient());
        root.addView(dash, new FrameLayout.LayoutParams(-1, -1));
        dash.loadUrl(ASSET_ORIGIN + "/assets/dashboard.html");
    }

    class DashboardClient extends WebViewClient {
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

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            runOnUiThread(new Runnable() {
                @Override public void run() { recoverDashboardRenderer(view); }
            });
            return true;
        }
    }

    void recoverDashboardRenderer(WebView oldView) {
        if (destroyed || dash != oldView) return;
        pendingRpc.clear();
        root.removeView(oldView);
        try { oldView.destroy(); } catch (Exception ignored) { }
        dash = null;
        createDashboard();
        restoreVisibleLayer();
        syncBackgroundService();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == CHOOSE_FILE) {
            finishFileSelection(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
        } else if (requestCode == REQ_OVERLAY || requestCode == REQ_BATTERY) {
            syncOverlayPermissionToDashboard();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        appForeground = true;
        if (overlay != null) overlay.hide();
        resumeWebViewsForForeground();
    }

    void finishFileSelection(Uri[] files) {
        fileChooserFlow = false;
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
                    syncBackgroundService();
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
                    setDashboardBackground();
                    for (Map.Entry<String, WebView> e : games.entrySet()) {
                        if (e.getKey().equals(acct)) setGameForeground(e.getValue());
                        else setGameBackground(e.getValue());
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
            if (serverCfgJson == null) {
                String fetched = httpGet("http://dy.dygame.net/h5/resource/config/serverCfg.json");
                if (fetched != null) serverCfgJson = fetched;
            }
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
        public String overlayStatus() {
            try {
                JSONObject o = new JSONObject();
                o.put("granted", Settings.canDrawOverlays(MainActivity.this));
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                o.put("batteryUnrestricted", Build.VERSION.SDK_INT < 23 || (pm != null && pm.isIgnoringBatteryOptimizations(getPackageName())));
                return o.toString();
            } catch (Exception e) {
                return "{\"granted\":false,\"batteryUnrestricted\":false}";
            }
        }

        @JavascriptInterface
        public void requestBatteryOptimization() {
            runOnUiThread(new Runnable() {
                public void run() { MainActivity.this.requestBatteryOptimization(); }
            });
        }

        @JavascriptInterface
        public void requestOverlayPermission() {
            runOnUiThread(new Runnable() {
                public void run() { MainActivity.this.requestOverlayPermission(); }
            });
        }

        @JavascriptInterface
        public void showOverlayGuide() {
            runOnUiThread(new Runnable() {
                public void run() { MainActivity.this.showOverlayGuideDialog(false); }
            });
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
            syncBackgroundService();
            return;
        }
        if (starting.containsKey(acct)) return;
        /* 通行证链接（...cardh.php?...action=passport）：uid 在返回页里，先拉一次再开 */
        final String raw = cfg.optString("url", "");
        if (raw != null && raw.startsWith("http") && (raw.contains("action=passport") || raw.contains("cardh.php") || raw.contains("card.php"))) {
            final Object request = new Object();
            starting.put(acct, request);
            hubStatus(acct, "starting");
            syncBackgroundService();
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
                            syncBackgroundService();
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
            syncBackgroundService();
            return;
        }
        String label = cfg.optString("label", acct);
        labels.put(acct, label);
        hubStatus(acct, "starting");

        final WebView v = newWebView();
        GameBridge bridge = new GameBridge(acct, v);
        v.addJavascriptInterface(bridge, "DyBotHostInput");
        v.setTag(bridge);
        GameClient client = new GameClient(bridge);
        bridge.client = client;
        v.setWebViewClient(client);
        games.put(acct, v);
        root.addView(v, new FrameLayout.LayoutParams(-1, -1));
        setGameBackground(v);
        dash.bringToFront();
        syncBackgroundService();

        StringBuilder q = new StringBuilder();
        String uid = cfg.optString("uid", "");
        String pwd = cfg.optString("pwd", "");
        String ser = cfg.optString("ser", "");
        if (uid.length() > 0) q.append("&_uid=").append(enc(uid));
        if (pwd.length() > 0) q.append("&_pwd=").append(enc(pwd));
        if (ser.length() == 0) ser = "ser21";
        q.append("&_ser=").append(enc(ser));
        String url = "http://dy.dygame.net/h5/index.html?" + q.substring(1);
        bridge.launchUrl = url;
        v.loadUrl(url);
    }

    void recoverGameRenderer(GameBridge oldBridge, WebView oldView) {
        recoverGameRenderer(oldBridge, oldView, "游戏页面渲染进程已重启，正在恢复");
    }

    void recoverGameRenderer(GameBridge oldBridge, WebView oldView, String message) {
        if (destroyed || oldBridge == null || !oldBridge.isCurrent()) return;
        String acct = oldBridge.acct;
        String url = oldBridge.launchUrl;
        boolean selected = acct.equals(front);
        hubLog(acct, "warn", message);
        clearRequests(oldView);
        games.remove(acct);
        root.removeView(oldView);
        try { oldView.destroy(); } catch (Exception ignored) { }
        if (url == null || url.length() == 0) {
            hubStatus(acct, "error");
            hubLog(acct, "error", "游戏页面恢复失败：缺少启动地址");
            syncBackgroundService();
            return;
        }
        WebView v = newWebView();
        GameBridge bridge = new GameBridge(acct, v);
        bridge.launchUrl = url;
        v.setTag(bridge);
        v.addJavascriptInterface(bridge, "DyBotHostInput");
        GameClient client = new GameClient(bridge);
        bridge.client = client;
        v.setWebViewClient(client);
        games.put(acct, v);
        root.addView(v, new FrameLayout.LayoutParams(-1, -1));
        if (selected) setGameForeground(v);
        else {
            setGameBackground(v);
            if (dash != null) dash.bringToFront();
        }
        v.loadUrl(url);
        syncBackgroundService();
    }

    class GameClient extends WebViewClient {
        static final int LOAD_TIMEOUT_MS = 15000;
        static final int MAX_REFRESHES = 3;
        final GameBridge bridge;
        final Handler loadHandler = new Handler(Looper.getMainLooper());
        boolean failed;
        boolean pageReady;
        int refreshes;
        Runnable loadTimeout;

        GameClient(GameBridge bridge) { this.bridge = bridge; }

        void armLoadTimeout() {
            if (loadTimeout != null) loadHandler.removeCallbacks(loadTimeout);
            loadTimeout = new Runnable() {
                @Override public void run() {
                    loadTimeout = null;
                    if (!bridge.isCurrent() || pageReady) return;
                    if (refreshes >= MAX_REFRESHES) {
                        refreshes = 0;
                        hubStatus(bridge.acct, "starting");
                        hubLog(bridge.acct, "warn", "游戏页面多次刷新仍未就绪，正在重建 WebView");
                        recoverGameRenderer(bridge, bridge.owner, "游戏页面多次刷新仍未就绪，正在重建 WebView");
                        return;
                    }
                    refreshes++;
                    hubStatus(bridge.acct, "starting");
                    hubLog(bridge.acct, "warn", "游戏页面 15 秒未就绪，自动刷新（第 " + refreshes + "/" + MAX_REFRESHES + " 次）");
                    bridge.owner.reload();
                }
            };
            loadHandler.postDelayed(loadTimeout, LOAD_TIMEOUT_MS);
        }

        void onBotReady(String page) {
            if (!bridge.isCurrent() || bridge.page == null || !bridge.page.equals(page)) return;
            pageReady = true;
            refreshes = 0;
            if (loadTimeout != null) loadHandler.removeCallbacks(loadTimeout);
            loadTimeout = null;
            hubStatus(bridge.acct, "running");
            hubLog(bridge.acct, "info", "游戏页面就绪");
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (!bridge.isCurrent()) return;
            failed = false;
            pageReady = false;
            bridge.clearPage();
            armLoadTimeout();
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
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest req, android.webkit.WebResourceError err) {
            if (bridge.isCurrent() && req != null && req.isForMainFrame()) {
                failed = true;
                bridge.clearPage();
                hubStatus(bridge.acct, "starting");
                hubLog(bridge.acct, "warn", "游戏页面加载失败，将自动重试: " + err.getDescription());
            }
        }
        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            runOnUiThread(new Runnable() {
                @Override public void run() { recoverGameRenderer(bridge, view); }
            });
            return true;
        }
    }
    class GameBridge {
        final String acct;
        final WebView owner;
        String page;
        String launchUrl;
        GameClient client;
        long backgroundProbeAt;
        long backgroundHeartbeat;
        long backgroundStaleAt;
        boolean backgroundProbePending;
        boolean backgroundRecoveryPending;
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

        @JavascriptInterface
        public void gameReady(String sourceAcct, String sourcePage) {
            runOnUiThread(new Runnable() {
                public void run() {
                    if (!isCurrent() || !acct.equals(sourceAcct) || client == null) return;
                    client.onBotReady(sourcePage);
                }
            });
        }

        /** 机器人页调用的 RPC：转给仪表盘里的 hub 处理，结果回到 __dybotReply */
        @JavascriptInterface
        public void rpc(String sourcePage, String method, String path, String body, String id) {
            runOnUiThread(new Runnable() {
                public void run() {
                    if (!isCurrent() || !ownsRequest(id) || !page.equals(sourcePage) || pendingRpc.containsKey(id)) return;
                    pendingRpc.put(id, GameBridge.this);
                    if (uiHandler != null) {
                        final GameBridge owner = GameBridge.this;
                        uiHandler.postDelayed(new Runnable() {
                            @Override public void run() {
                                if (pendingRpc.get(id) == owner) {
                                    replyGame(id, false, "{\"error\":\"后台控制台响应超时\"}");
                                }
                            }
                        }, RPC_TIMEOUT_MS);
                    }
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
    void hubLog(String acct, String level, String message) {
        final String js = "window.__hubLog&&window.__hubLog(" + JSONObject.quote(acct) + ","
                + JSONObject.quote(level) + "," + JSONObject.quote(message) + ")";
        runOnUiThread(new Runnable() {
            public void run() {
                if (dash != null) dash.evaluateJavascript(js, null);
            }
        });
    }

    void setDashboardForeground() {
        dash.setVisibility(View.VISIBLE);
        dash.setAlpha(1f);
        dash.setClickable(true);
        dash.setFocusable(true);
        dash.setFocusableInTouchMode(true);
        dash.bringToFront();
    }

    void setDashboardBackground() {
        dash.setVisibility(View.VISIBLE);
        dash.setAlpha(1f);
        dash.setClickable(false);
        dash.setFocusable(false);
        dash.setFocusableInTouchMode(false);
    }

    void setGameForeground(WebView v) {
        v.setVisibility(View.VISIBLE);
        v.setAlpha(1f);
        v.setClickable(true);
        v.setFocusable(true);
        v.setFocusableInTouchMode(true);
        v.bringToFront();
    }

    void setGameBackground(WebView v) {
        v.setVisibility(View.VISIBLE);
        v.setAlpha(1f);
        v.setClickable(false);
        v.setFocusable(false);
        v.setFocusableInTouchMode(false);
    }

    void hideAllViews() {
        setDashboardForeground();
        for (WebView v : games.values()) setGameBackground(v);
    }

    void restoreVisibleLayer() {
        WebView selected = front == null ? null : games.get(front);
        if (selected == null) {
            front = null;
            hideAllViews();
            return;
        }
        setDashboardBackground();
        for (Map.Entry<String, WebView> e : games.entrySet()) {
            if (e.getValue() == selected) setGameForeground(e.getValue());
            else setGameBackground(e.getValue());
        }
    }

    void resumeWebViewsForForeground() {
        if (destroyed) return;
        try {
            if (dash != null) {
                dash.onResume();
                dash.resumeTimers();
                dash.setVisibility(View.VISIBLE);
                dash.invalidate();
            }
            for (WebView v : games.values()) {
                GameBridge bridge = (GameBridge) v.getTag();
                if (bridge != null) bridge.backgroundProbePending = false;
                v.onResume();
                v.resumeTimers();
                v.setVisibility(View.VISIBLE);
                v.invalidate();
            }
            restoreVisibleLayer();
        } catch (Exception ignored) { }
    }

    /* ---------------- 后台运行 / 悬浮框 ---------------- */

    void maybeAskOverlayPermission() {
        if (Settings.canDrawOverlays(this)) return;
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (prefs.getBoolean("overlay_prompted", false)) return;
        prefs.edit().putBoolean("overlay_prompted", true).apply();
        showOverlayGuideDialog(false);
    }

    void showOverlayGuideDialog(final boolean afterReturn) {
        if (overlayDialogOpen || Settings.canDrawOverlays(this) || isFinishing()) return;
        overlayDialogOpen = true;
        String title = afterReturn ? "还没有开启悬浮窗权限" : "开启后台悬浮窗权限";
        StringBuilder msg = new StringBuilder();
        if (afterReturn) {
            msg.append("检测到悬浮窗权限仍未开启，最小化后将无法显示悬浮框。请按下面步骤开启：\n\n");
        } else {
            msg.append("授权「显示在其他应用上层」后，最小化应用时会显示可收起/展开的运行悬浮框，并在后台继续挂机。\n\n");
        }
        msg.append("开启步骤：\n")
            .append("1. 点下方「打开系统设置」\n")
            .append("2. 在系统设置中找到「显示在其他应用上层」/「悬浮窗」开关\n")
            .append("3. 找到并打开「地狱之门挂机」的开关，然后返回本应用\n\n")
            .append("常见机型路径：\n")
            .append("· 原生 Android / Pixel：设置 → 应用 → 特殊应用权限 → 显示在其他应用上层\n")
            .append("· 小米 / Redmi：设置 → 应用设置 → 应用管理 → 地狱之门挂机 → 权限管理 → 显示悬浮窗\n")
            .append("· 华为 / 荣耀：设置 → 应用 → 权限管理 → 悬浮窗\n")
            .append("· OPPO / 一加 / realme：设置 → 应用 → 特殊应用权限 → 悬浮窗管理\n")
            .append("· vivo / iQOO：设置 → 应用与权限 → 权限管理 → 悬浮窗\n")
            .append("如果菜单名称不同，请在设置中搜索「悬浮窗」或「显示在其他应用上层」；设置页没有自动跳到本应用时，手动找到「地狱之门挂机」。");
        try {
            AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(title)
                .setMessage(msg.toString())
                .setPositiveButton("打开系统设置", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        openOverlaySettings();
                    }
                })
                .setNeutralButton("打开应用详情", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        openAppDetailsForOverlay();
                    }
                })
                .setNegativeButton("稍后", null)
                .show();
            dialog.setOnDismissListener(new DialogInterface.OnDismissListener() {
                @Override
                public void onDismiss(DialogInterface dialog) {
                    overlayDialogOpen = false;
                }
            });
        } catch (Exception e) {
            overlayDialogOpen = false;
        }
    }

    void requestOverlayPermission() {
        if (Settings.canDrawOverlays(this)) {
            Toast.makeText(this, "悬浮窗权限已开启，最小化后自动显示", Toast.LENGTH_SHORT).show();
            syncOverlayPermissionToDashboard();
            return;
        }
        /* 先展示步骤说明，再进入系统设置，避免用户不知道要找哪个开关 */
        showOverlayGuideDialog(false);
    }

    void openOverlaySettings() {
        if (Settings.canDrawOverlays(this)) {
            syncOverlayPermissionToDashboard();
            Toast.makeText(this, "悬浮窗权限已开启，最小化后自动显示", Toast.LENGTH_SHORT).show();
            return;
        }
        overlayFlow = true;
        awaitingOverlayReturn = true;
        Intent intent = new Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:" + getPackageName())
        );
        if (launchSettings(intent, REQ_OVERLAY)) return;
        if (launchSettings(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION), REQ_OVERLAY)) return;
        openAppDetailsForOverlay();
    }

    void openAppDetailsForOverlay() {
        if (Settings.canDrawOverlays(this)) {
            syncOverlayPermissionToDashboard();
            return;
        }
        overlayFlow = true;
        awaitingOverlayReturn = true;
        Intent details = new Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.parse("package:" + getPackageName())
        );
        if (launchSettings(details, REQ_OVERLAY)) return;
        if (launchSettings(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS), REQ_OVERLAY)) return;
        if (launchSettings(new Intent(Settings.ACTION_SETTINGS), REQ_OVERLAY)) return;
        overlayFlow = false;
        awaitingOverlayReturn = false;
        Toast.makeText(
            this,
            "无法打开系统设置，请手动到：设置 → 应用 → 特殊应用权限 → 显示在其他应用上层 → 开启地狱之门挂机",
            Toast.LENGTH_LONG
        ).show();
    }

    void requestBatteryOptimization() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            Toast.makeText(this, "当前系统不需要电池优化授权", Toast.LENGTH_SHORT).show();
            syncOverlayPermissionToDashboard();
            return;
        }
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null && pm.isIgnoringBatteryOptimizations(getPackageName())) {
            Toast.makeText(this, "后台保活已开启", Toast.LENGTH_SHORT).show();
            syncOverlayPermissionToDashboard();
            return;
        }
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:" + getPackageName()));
            if (!launchSettings(intent, REQ_BATTERY)) {
                launchSettings(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS), REQ_BATTERY);
            }
        } catch (Exception e) {
            try {
                launchSettings(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS), REQ_BATTERY);
            } catch (Exception ignored) {
                Toast.makeText(this, "无法打开电池设置，请手动将本应用设为不受限制", Toast.LENGTH_LONG).show();
            }
        }
    }

    boolean launchSettings(Intent intent, int requestCode) {
        try {
            startActivityForResult(intent, requestCode);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    void syncOverlayPermissionToDashboard() {
        final WebView v = dash;
        if (v == null) return;
        runOnUiThread(new Runnable() {
            public void run() {
                if (dash == v) v.evaluateJavascript("window.__dyOverlayStatus&&window.__dyOverlayStatus()", null);
            }
        });
    }

    void startOverlayTicker() {
        if (destroyed || tickerRunning || uiHandler == null) return;
        tickerRunning = true;
        uiHandler.post(overlayTicker);
    }

    void pumpGameWebViews() {
        if (destroyed) return;
        final String js = "(function(){try{var b=window.__dybot;return b&&b.heartbeat?b.heartbeat():0;}catch(e){return 0;}})()";
        long now = System.currentTimeMillis();
        for (Map.Entry<String, WebView> entry : new HashMap<String, WebView>(games).entrySet()) {
            final String acct = entry.getKey();
            final WebView v = entry.getValue();
            final GameBridge bridge = (GameBridge) v.getTag();
            if (bridge != null && bridge.backgroundProbePending
                    && now - bridge.backgroundProbeAt > BACKGROUND_PROBE_TIMEOUT_MS) {
                bridge.backgroundProbePending = false;
                recoverStalledGame(bridge, v, "后台游戏页面探针无响应，正在重建 WebView");
                continue;
            }
            if (bridge == null || bridge.client == null) continue;
            try {
                v.onResume();
                v.resumeTimers();
                if (!bridge.client.pageReady) continue;
                bridge.backgroundProbePending = true;
                bridge.backgroundProbeAt = now;
                v.evaluateJavascript(js, new ValueCallback<String>() {
                    @Override public void onReceiveValue(String result) {
                        if (!bridge.isCurrent()) return;
                        bridge.backgroundProbePending = false;
                        long heartbeat = decodeHeartbeat(result);
                        long checkedAt = System.currentTimeMillis();
                        if (heartbeat <= 0) return;
                        bridge.backgroundHeartbeat = heartbeat;
                        if (checkedAt - heartbeat > BACKGROUND_HEARTBEAT_TIMEOUT_MS) {
                            if (bridge.backgroundStaleAt == 0) bridge.backgroundStaleAt = checkedAt;
                            if (checkedAt - bridge.backgroundStaleAt >= BACKGROUND_PROBE_TIMEOUT_MS) {
                                recoverStalledGame(bridge, v, "后台机器人心跳超过 15 秒未更新，正在重建 WebView");
                            }
                        } else {
                            bridge.backgroundStaleAt = 0;
                        }
                    }
                });
            } catch (Exception ignored) { }
        }
    }

    void recoverStalledGame(GameBridge bridge, WebView view, String message) {
        if (bridge == null || view == null || !bridge.isCurrent() || bridge.backgroundRecoveryPending) return;
        bridge.backgroundRecoveryPending = true;
        hubLog(bridge.acct, "warn", message);
        recoverGameRenderer(bridge, view);
    }

    static long decodeHeartbeat(String raw) {
        if (raw == null || raw.equals("null")) return 0;
        try {
            Object value = new JSONTokener(raw).nextValue();
            return value instanceof Number ? ((Number) value).longValue() : 0;
        } catch (Exception e) {
            return 0;
        }
    }

    void fetchOverlayData() {
        if (destroyed || dash == null || overlayDataPending) return;
        overlayDataPending = true;
        final int request = ++overlayDataRequest;
        if (uiHandler != null) {
            uiHandler.postDelayed(new Runnable() {
                @Override public void run() {
                    if (!overlayDataPending || overlayDataRequest != request) return;
                    overlayDataPending = false;
                    if (!appForeground && !overlayRecoveryPending && dash != null) {
                        overlayRecoveryPending = true;
                        overlayDataRequest++;
                        WebView stale = dash;
                        recoverDashboardRenderer(stale);
                        overlayRecoveryPending = false;
                    }
                }
            }, 8000);
        }
        dash.evaluateJavascript(
            "(function(){try{return window.__hubOverlayData?window.__hubOverlayData():'';}catch(e){return '';}})()",
            new ValueCallback<String>() {
                @Override public void onReceiveValue(String raw) {
                    if (overlayDataRequest == request) overlayDataPending = false;
                    if (destroyed) return;
                    String json = decodeJsString(raw);
                    if (json == null || json.length() == 0) return;
                    try {
                        JSONObject data = new JSONObject(json);
                        lastOverlayData = data;
                        if (overlay != null && overlay.isShowing()) overlay.update(data);
                        if (BotService.isRunning()) BotService.updateNotification(MainActivity.this, notificationText(data));
                    } catch (Exception ignored) { }
                }
            }
        );
    }

    static String decodeJsString(String raw) {
        if (raw == null || raw.equals("null")) return null;
        try {
            Object value = new JSONTokener(raw).nextValue();
            return value instanceof String ? (String) value : null;
        } catch (Exception e) {
            return null;
        }
    }

    static String notificationText(JSONObject data) {
        if (data == null) return "正在后台运行挂机脚本";
        int total = data.optInt("total", 0);
        if (total <= 0) return "暂无账号";
        StringBuilder sb = new StringBuilder();
        sb.append("运行 ").append(data.optInt("running", 0));
        int paused = data.optInt("paused", 0);
        if (paused > 0) sb.append(" · 暂停 ").append(paused);
        int starting = data.optInt("starting", 0);
        if (starting > 0) sb.append(" · 启动 ").append(starting);
        int error = data.optInt("error", 0);
        if (error > 0) sb.append(" · 异常 ").append(error);
        sb.append(" · 共 ").append(total);
        JSONArray accounts = data.optJSONArray("accounts");
        if (accounts != null) {
            for (int i = 0; i < accounts.length(); i++) {
                JSONObject a = accounts.optJSONObject(i);
                if (a == null) continue;
                if ("running".equals(a.optString("status"))
                        && !a.optBoolean("paused", false)) {
                    String room = a.optString("room", "");
                    if (room.length() > 0) {
                        sb.append(" · ").append(a.optString("label", "")).append(" @ ").append(room);
                        break;
                    }
                }
            }
        }
        return sb.toString();
    }

    void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33 && !notificationPermissionAsked
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            notificationPermissionAsked = true;
            try {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFY);
            } catch (Exception ignored) { }
        }
    }

    void syncBackgroundService() {
        if (destroyed) return;
        if (games.isEmpty() && starting.isEmpty()) {
            BotService.stop(this);
            return;
        }
        requestNotificationPermissionIfNeeded();
        String text = lastOverlayData != null ? notificationText(lastOverlayData) : "正在后台运行挂机脚本";
        try {
            if (!BotService.isRunning()) BotService.start(this, text);
            else BotService.updateNotification(this, text);
        } catch (Exception e) {
            Toast.makeText(this, "启动后台服务失败: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
        startOverlayTicker();
    }

    @Override
    protected void onStart() {
        super.onStart();
        appForeground = true;
        if (overlay != null) overlay.hide();
        syncOverlayPermissionToDashboard();
    }

    @Override
    protected void onResume() {
        super.onResume();
        appForeground = true;
        resumeWebViewsForForeground();
        boolean granted = Settings.canDrawOverlays(this);
        boolean handledReturn = false;
        if (awaitingOverlayReturn) {
            awaitingOverlayReturn = false;
            overlayFlow = false;
            handledReturn = true;
            syncOverlayPermissionToDashboard();
            if (granted) {
                Toast.makeText(this, "悬浮窗权限已开启，最小化后自动显示", Toast.LENGTH_SHORT).show();
            } else {
                showOverlayGuideDialog(true);
            }
        } else {
            overlayFlow = false;
            syncOverlayPermissionToDashboard();
        }
        if (missedOverlayOnBackground) {
            missedOverlayOnBackground = false;
            if (!granted && !handledReturn) showOverlayGuideDialog(false);
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        appForeground = false;
        if (isFinishing() || isChangingConfigurations() || overlayFlow || fileChooserFlow) return;
        for (WebView v : games.values()) {
            v.onResume();
            v.resumeTimers();
        }
        if (dash != null) {
            dash.onResume();
            dash.resumeTimers();
        }
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null && !pm.isInteractive()) {
            startOverlayTicker();
            return;
        }
        if (Settings.canDrawOverlays(this)) {
            missedOverlayOnBackground = false;
            if (overlay != null) {
                overlay.show(lastOverlayData);
                startOverlayTicker();
                fetchOverlayData();
            }
        } else {
            missedOverlayOnBackground = true;
            startOverlayTicker();
            Toast.makeText(this, "未开启悬浮窗权限，无法显示后台悬浮框；回到应用后按引导开启", Toast.LENGTH_LONG).show();
        }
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
        if (Build.VERSION.SDK_INT >= 26) w.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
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

    void showBackChoice() {
        new AlertDialog.Builder(this)
            .setTitle("退出地狱之门挂机")
            .setMessage("选择后台运行，挂机会继续执行；选择退出程序才会停止脚本。")
            .setPositiveButton("后台运行", new DialogInterface.OnClickListener() {
                @Override public void onClick(DialogInterface dialog, int which) {
                    syncBackgroundService();
                    moveTaskToBack(true);
                }
            })
            .setNegativeButton("退出程序", new DialogInterface.OnClickListener() {
                @Override public void onClick(DialogInterface dialog, int which) {
                    BotService.stop(MainActivity.this);
                    finishAndRemoveTask();
                }
            })
            .setNeutralButton("取消", null)
            .show();
    }

    @Override
    public void onBackPressed() {
        if (front != null) {
            front = null;
            hideAllViews();
            return;
        }
        showBackChoice();
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        finishFileSelection(null);
        if (uiHandler != null) uiHandler.removeCallbacks(overlayTicker);
        tickerRunning = false;
        if (overlay != null) overlay.destroy();
        BotService.stop(this);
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
