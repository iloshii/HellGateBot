package local.dybot;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 最小化后显示的系统悬浮框：可拖动，点击收起框展开，展开后可查看账号状态/房间/血蓝/拾取/最近日志。
 * 悬浮框不抢占输入焦点，也不阻塞游戏 WebView 运行。
 */
class OverlayController {
    private static final String PREFS = "dybot_overlay";
    private static final int MAX_ROWS = 4;

    private static final int C_BG = 0xF0181D2B;
    private static final int C_BORDER = 0x33FFFFFF;
    private static final int C_TEXT = 0xFFF3F6FC;
    private static final int C_MUTED = 0xFF9AA6BC;
    private static final int C_SUBTLE = 0xFF7F8BA3;
    private static final int C_ACCENT = 0xFF6EA8FF;
    private static final int C_RUN = 0xFF4ADE80;
    private static final int C_PAUSE = 0xFFFBBF24;
    private static final int C_START = 0xFF60A5FA;
    private static final int C_ERR = 0xFFF87171;
    private static final int C_STOP = 0xFF94A3B8;

    private final Context context;
    private final WindowManager wm;
    private final SharedPreferences prefs;
    private final int touchSlop;

    private LinearLayout root;
    private LinearLayout collapsedView;
    private LinearLayout expandedView;
    private LinearLayout rowsBox;
    private View collapsedDot;
    private View headerDot;
    private TextView pillText;
    private TextView pillSub;
    private TextView headerSubtitle;
    private TextView footerNote;
    private WindowManager.LayoutParams params;
    private boolean attached = false;
    private boolean expanded = false;
    private JSONObject lastData;
    private String lastKey = "";

    OverlayController(Context ctx) {
        context = ctx.getApplicationContext();
        wm = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
        prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        touchSlop = ViewConfiguration.get(context).getScaledTouchSlop();
        expanded = prefs.getBoolean("expanded", false);
    }

    boolean canShow() {
        return Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(context);
    }

    boolean isShowing() {
        return attached && root != null;
    }

    void show(JSONObject data) {
        if (!canShow() || wm == null) return;
        if (data != null) lastData = data;
        if (root == null) build();
        if (!attached) {
            params = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                    | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                    | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT
            );
            params.gravity = Gravity.TOP | Gravity.START;
            int screenW = context.getResources().getDisplayMetrics().widthPixels;
            params.x = prefs.getInt("x", Math.max(0, screenW - dp(190)));
            params.y = prefs.getInt("y", dp(64));
            try {
                wm.addView(root, params);
                attached = true;
            } catch (Exception e) {
                attached = false;
                return;
            }
            applyExpanded();
            render(lastData, true);
            root.post(new Runnable() {
                public void run() { clampToScreen(); }
            });
        } else {
            render(lastData, true);
        }
    }

    void hide() {
        if (root != null && attached) {
            try {
                wm.removeView(root);
            } catch (Exception ignored) { }
        }
        attached = false;
    }

    void destroy() {
        hide();
        root = null;
        collapsedView = null;
        expandedView = null;
        rowsBox = null;
        lastData = null;
        lastKey = "";
    }

    void update(JSONObject data) {
        if (data == null) return;
        lastData = data;
        render(data, false);
    }

    private void build() {
        root = new LinearLayout(context);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackground(round(C_BG, C_BORDER, 1, 16));
        root.setElevation(dp(10));
        root.setClickable(true);
        setupTouch();

        collapsedView = new LinearLayout(context);
        collapsedView.setOrientation(LinearLayout.HORIZONTAL);
        collapsedView.setGravity(Gravity.CENTER_VERTICAL);
        collapsedView.setPadding(dp(12), dp(9), dp(11), dp(9));
        collapsedDot = makeDot(dp(9));
        collapsedView.addView(collapsedDot);
        pillText = makeText(13, C_TEXT, true);
        pillText.setPadding(dp(8), 0, 0, 0);
        collapsedView.addView(pillText);
        pillSub = makeText(10, C_MUTED, false);
        pillSub.setPadding(dp(7), 0, 0, 0);
        pillSub.setSingleLine(true);
        pillSub.setEllipsize(TextUtils.TruncateAt.END);
        pillSub.setMaxWidth(dp(88));
        collapsedView.addView(pillSub);
        TextView chevron = makeText(11, C_MUTED, false);
        chevron.setText("▾");
        chevron.setPadding(dp(8), 0, 0, 0);
        collapsedView.addView(chevron);

        expandedView = new LinearLayout(context);
        expandedView.setOrientation(LinearLayout.VERTICAL);
        expandedView.setPadding(dp(14), dp(12), dp(14), dp(12));
        int screenW = context.getResources().getDisplayMetrics().widthPixels;
        int cardWidth = Math.min(dp(320), Math.max(dp(220), screenW - dp(40)));
        expandedView.setLayoutParams(new LinearLayout.LayoutParams(cardWidth, LinearLayout.LayoutParams.WRAP_CONTENT));

        LinearLayout header = new LinearLayout(context);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        headerDot = makeDot(dp(9));
        header.addView(headerDot);
        LinearLayout headerText = new LinearLayout(context);
        headerText.setOrientation(LinearLayout.VERTICAL);
        headerText.setPadding(dp(8), 0, dp(8), 0);
        headerText.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        TextView title = makeText(13, C_TEXT, true);
        title.setText("地狱之门挂机");
        headerText.addView(title);
        headerSubtitle = makeText(10, C_MUTED, false);
        headerSubtitle.setPadding(0, dp(2), 0, 0);
        headerSubtitle.setSingleLine(true);
        headerSubtitle.setEllipsize(TextUtils.TruncateAt.END);
        headerText.addView(headerSubtitle);
        header.addView(headerText);
        TextView collapse = makeActionButton("收起", false);
        collapse.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) { setExpanded(false); }
        });
        header.addView(collapse);
        expandedView.addView(header);

        View divider = new View(context);
        divider.setBackgroundColor(0x1FFFFFFF);
        LinearLayout.LayoutParams dividerLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(1)
        );
        dividerLp.topMargin = dp(9);
        dividerLp.bottomMargin = dp(3);
        expandedView.addView(divider, dividerLp);

        rowsBox = new LinearLayout(context);
        rowsBox.setOrientation(LinearLayout.VERTICAL);
        expandedView.addView(rowsBox);

        LinearLayout footer = new LinearLayout(context);
        footer.setOrientation(LinearLayout.HORIZONTAL);
        footer.setGravity(Gravity.CENTER_VERTICAL);
        footer.setPadding(0, dp(8), 0, 0);
        footerNote = makeText(10, C_MUTED, false);
        footerNote.setSingleLine(true);
        footerNote.setEllipsize(TextUtils.TruncateAt.END);
        footerNote.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        footer.addView(footerNote);
        TextView open = makeActionButton("打开应用", true);
        open.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) { openApp(); }
        });
        footer.addView(open);
        expandedView.addView(footer);

        root.addView(collapsedView);
        root.addView(expandedView);
        applyExpanded();
    }

    private void applyExpanded() {
        if (collapsedView == null || expandedView == null) return;
        collapsedView.setVisibility(expanded ? View.GONE : View.VISIBLE);
        expandedView.setVisibility(expanded ? View.VISIBLE : View.GONE);
        if (root != null && attached) {
            root.requestLayout();
            root.post(new Runnable() {
                public void run() { clampToScreen(); }
            });
        }
    }

    private void setExpanded(boolean value) {
        if (expanded == value) return;
        expanded = value;
        prefs.edit().putBoolean("expanded", value).apply();
        applyExpanded();
        if (expanded && lastData != null) render(lastData, true);
    }

    private void setupTouch() {
        root.setOnTouchListener(new View.OnTouchListener() {
            float downX, downY;
            int startX, startY;
            boolean moved;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        downX = e.getRawX();
                        downY = e.getRawY();
                        startX = params != null ? params.x : 0;
                        startY = params != null ? params.y : 0;
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        if (params == null) return true;
                        float dx = e.getRawX() - downX;
                        float dy = e.getRawY() - downY;
                        if (!moved && Math.abs(dx) + Math.abs(dy) > touchSlop) moved = true;
                        if (moved) {
                            params.x = startX + Math.round(dx);
                            params.y = startY + Math.round(dy);
                            clampParams();
                            moveView();
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        if (!moved && e.getActionMasked() == MotionEvent.ACTION_UP && !expanded) {
                            setExpanded(true);
                        } else if (moved && params != null) {
                            prefs.edit().putInt("x", params.x).putInt("y", params.y).apply();
                        }
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    private void render(JSONObject data, boolean force) {
        if (root == null || pillText == null) return;
        if (data == null) {
            lastKey = "";
            pillText.setText("正在读取…");
            pillSub.setText("");
            setDot(collapsedDot, C_STOP);
            if (headerSubtitle != null) headerSubtitle.setText("正在连接控制台");
            if (expanded && rowsBox != null) {
                rowsBox.removeAllViews();
                TextView loading = makeText(11, C_MUTED, false);
                loading.setText("正在读取后台状态…");
                loading.setPadding(0, dp(8), 0, dp(8));
                rowsBox.addView(loading);
            }
            return;
        }
        String key = data.toString();
        if (!force && key.equals(lastKey)) return;
        lastKey = key;
        int total = data.optInt("total", 0);
        int running = data.optInt("running", 0);
        int paused = data.optInt("paused", 0);
        int starting = data.optInt("starting", 0);
        int error = data.optInt("error", 0);
        int dotColor = running > 0 ? C_RUN : starting > 0 ? C_START : paused > 0 ? C_PAUSE : error > 0 ? C_ERR : C_STOP;

        setDot(collapsedDot, dotColor);
        if (total <= 0) {
            pillText.setText("暂无账号");
            pillSub.setText("");
        } else {
            pillText.setText("运行 " + running + " / " + total);
            String sub = paused > 0 ? "暂停 " + paused : (starting > 0 ? "启动 " + starting : "");
            if (sub.length() == 0) sub = firstRoom(data);
            if (sub.length() == 0) sub = "后台";
            pillSub.setText(sub);
        }

        setDot(headerDot, dotColor);
        StringBuilder summary = new StringBuilder();
        if (total <= 0) {
            summary.append("暂无账号");
        } else {
            summary.append("运行 ").append(running);
            if (paused > 0) summary.append(" · 暂停 ").append(paused);
            if (starting > 0) summary.append(" · 启动 ").append(starting);
            if (error > 0) summary.append(" · 异常 ").append(error);
            summary.append(" · 共 ").append(total);
        }
        headerSubtitle.setText(summary.toString());
        footerNote.setText(running > 0 || starting > 0 ? "后台运行中" : (paused > 0 ? "已暂停" : (error > 0 ? "有账号异常" : "后台待机")));

        if (expanded) renderRows(data);
    }

    private void renderRows(JSONObject data) {
        if (rowsBox == null) return;
        rowsBox.removeAllViews();
        JSONArray arr = data.optJSONArray("accounts");
        List<JSONObject> list = new ArrayList<JSONObject>();
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject a = arr.optJSONObject(i);
                if (a != null) list.add(a);
            }
        }
        if (list.isEmpty()) {
            TextView empty = makeText(11, C_MUTED, false);
            empty.setText("还没有账号");
            empty.setPadding(0, dp(8), 0, dp(8));
            rowsBox.addView(empty);
            return;
        }
        Collections.sort(list, new Comparator<JSONObject>() {
            @Override
            public int compare(JSONObject a, JSONObject b) {
                return accountPriority(a) - accountPriority(b);
            }
        });
        int max = Math.min(list.size(), MAX_ROWS);
        for (int i = 0; i < max; i++) {
            if (i > 0) {
                View sep = new View(context);
                sep.setBackgroundColor(0x14FFFFFF);
                rowsBox.addView(sep, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(1)));
            }
            rowsBox.addView(buildRow(list.get(i)));
        }
        if (list.size() > max) {
            TextView more = makeText(10, C_MUTED, false);
            more.setText("还有 " + (list.size() - max) + " 个账号，打开应用查看全部");
            more.setPadding(0, dp(8), 0, 0);
            rowsBox.addView(more);
        }
    }

    private View buildRow(JSONObject a) {
        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, dp(8), 0, dp(8));

        String status = a.optString("status", "stopped");
        boolean paused = a.optBoolean("paused", false);
        int color = statusColor(status, paused);

        View dot = new View(context);
        setDot(dot, color);
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(8), dp(8));
        dotLp.topMargin = dp(4);
        dotLp.rightMargin = dp(9);
        row.addView(dot, dotLp);

        LinearLayout copy = new LinearLayout(context);
        copy.setOrientation(LinearLayout.VERTICAL);
        copy.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));

        LinearLayout top = new LinearLayout(context);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        TextView label = makeText(12, C_TEXT, true);
        label.setText(a.optString("label", a.optString("id", "账号")));
        label.setSingleLine(true);
        label.setEllipsize(TextUtils.TruncateAt.END);
        label.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        top.addView(label);
        TextView statusView = makeText(10, color, false);
        statusView.setText(a.optString("statusText", status));
        statusView.setPadding(dp(6), 0, 0, 0);
        top.addView(statusView);
        copy.addView(top);

        StringBuilder detail = new StringBuilder();
        String room = a.optString("room", "");
        String enemy = a.optString("enemy", "");
        String modal = a.optString("modal", "");
        if (room.length() > 0) detail.append(room);
        else if ("starting".equals(status)) detail.append("启动中…");
        else if ("running".equals(status) && paused) detail.append("已暂停");
        else if ("stopped".equals(status)) detail.append("未运行");
        else detail.append("—");
        if (enemy.length() > 0) detail.append(" · ").append(enemy);
        if (modal.length() > 0) detail.append(" · ").append(modal);
        appendMeter(detail, "血", a, "hp", "hpMax");
        appendMeter(detail, "蓝", a, "mp", "mpMax");
        int pickups = a.optInt("pickups", 0);
        if (pickups > 0) detail.append(" · 拾取 ").append(pickups);
        TextView detailView = makeText(10, C_MUTED, false);
        detailView.setText(detail.toString());
        detailView.setSingleLine(true);
        detailView.setEllipsize(TextUtils.TruncateAt.END);
        detailView.setPadding(0, dp(3), 0, 0);
        copy.addView(detailView);

        JSONObject log = a.optJSONObject("log");
        if (log != null) {
            String message = log.optString("msg", "");
            if (message.length() > 0) {
                String timestamp = formatLogTime(log.optLong("t", 0));
                String level = log.optString("level", "info");
                int logColor = "error".equals(level) ? 0xFFFF8B91 : ("warn".equals(level) ? 0xFFF6C879 : ("info".equals(level) ? 0xFFBEC4D0 : C_SUBTLE));
                TextView logView = makeText(9, logColor, false);
                logView.setText(timestamp.length() > 0 ? timestamp + " " + message : message);
                logView.setSingleLine(true);
                logView.setEllipsize(TextUtils.TruncateAt.END);
                logView.setPadding(0, dp(2), 0, 0);
                copy.addView(logView);
            }
        }

        row.addView(copy);
        return row;
    }
    private static String formatLogTime(long timestamp) {
        if (timestamp <= 0) return "";
        return new SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(new Date(timestamp));
    }

    private static int accountPriority(JSONObject a) {
        String status = a.optString("status", "");
        boolean paused = a.optBoolean("paused", false);
        if ("running".equals(status)) return paused ? 1 : 0;
        if ("starting".equals(status)) return 2;
        if ("error".equals(status)) return 3;
        return 4;
    }

    private static int statusColor(String status, boolean paused) {
        if ("running".equals(status)) return paused ? C_PAUSE : C_RUN;
        if ("starting".equals(status)) return C_START;
        if ("error".equals(status)) return C_ERR;
        return C_STOP;
    }

    private static void appendMeter(StringBuilder sb, String name, JSONObject a, String key, String maxKey) {
        if (!a.has(key) || a.isNull(key) || !a.has(maxKey) || a.isNull(maxKey)) return;
        double value = a.optDouble(key, Double.NaN);
        double max = a.optDouble(maxKey, Double.NaN);
        if (Double.isNaN(value) || Double.isNaN(max) || max <= 0) return;
        int pct = (int) Math.round(Math.max(0, Math.min(100, value / max * 100)));
        sb.append(" · ").append(name).append(" ").append(pct).append("%");
    }

    private static String firstRoom(JSONObject data) {
        JSONArray arr = data.optJSONArray("accounts");
        if (arr == null) return "";
        String fallback = "";
        for (int i = 0; i < arr.length(); i++) {
            JSONObject a = arr.optJSONObject(i);
            if (a == null) continue;
            String room = a.optString("room", "");
            if (room.length() == 0) continue;
            String status = a.optString("status", "");
            if ("stopped".equals(status) || "error".equals(status)) continue;
            if ("running".equals(status) && !a.optBoolean("paused", false)) return room;
            if (fallback.length() == 0) fallback = room;
        }
        return fallback;
    }

    private void openApp() {
        try {
            Intent i = new Intent(context, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
            context.startActivity(i);
        } catch (Exception ignored) { }
    }

    private void moveView() {
        if (!attached || root == null || params == null) return;
        try {
            wm.updateViewLayout(root, params);
        } catch (Exception ignored) { }
    }

    private void clampToScreen() {
        if (params == null || root == null) return;
        int oldX = params.x;
        int oldY = params.y;
        clampParams();
        if (oldX != params.x || oldY != params.y) moveView();
    }

    private void clampParams() {
        if (params == null || root == null) return;
        int screenW = context.getResources().getDisplayMetrics().widthPixels;
        int screenH = context.getResources().getDisplayMetrics().heightPixels;
        int w = root.getWidth() > 0 ? root.getWidth() : dp(170);
        int h = root.getHeight() > 0 ? root.getHeight() : dp(44);
        int maxX = Math.max(0, screenW - w);
        int minY = dp(24);
        int maxY = Math.max(minY, screenH - h - dp(24));
        if (params.x < 0) params.x = 0;
        if (params.x > maxX) params.x = maxX;
        if (params.y < minY) params.y = minY;
        if (params.y > maxY) params.y = maxY;
    }

    private static int overlayType() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            : WindowManager.LayoutParams.TYPE_PHONE;
    }

    private TextView makeText(int sp, int color, boolean bold) {
        TextView tv = new TextView(context);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        tv.setTextColor(color);
        tv.setIncludeFontPadding(false);
        if (bold) tv.setTypeface(null, Typeface.BOLD);
        return tv;
    }

    private TextView makeActionButton(String label, boolean primary) {
        TextView tv = makeText(11, primary ? 0xFF0B1424 : C_TEXT, true);
        tv.setText(label);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(dp(10), dp(5), dp(10), dp(5));
        tv.setBackground(round(primary ? C_ACCENT : 0x22FFFFFF, primary ? 0 : C_BORDER, primary ? 0 : 1, 10));
        tv.setClickable(true);
        return tv;
    }

    private View makeDot(int size) {
        View v = new View(context);
        v.setLayoutParams(new LinearLayout.LayoutParams(size, size));
        return v;
    }

    private void setDot(View v, int color) {
        if (v == null) return;
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(color);
        v.setBackground(d);
    }

    private GradientDrawable round(int fill, int stroke, int strokeDp, float radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(fill);
        d.setCornerRadius(dp(radiusDp));
        if (strokeDp > 0 && (stroke >>> 24) != 0) d.setStroke(dp(strokeDp), stroke);
        return d;
    }

    private int dp(float value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}
