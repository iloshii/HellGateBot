package local.dybot;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * 后台运行前台服务：保持进程优先级并持有 PARTIAL_WAKE_LOCK，
 * 让最小化/息屏后的 WebView 机器人定时器继续执行；通知栏持续显示运行摘要。
 */
public class BotService extends Service {
    static final String CHANNEL_ID = "dybot_background_v2";
    static final int NOTIFY_ID = 1101;

    private static volatile boolean active = false;
    private static volatile String lastText = "后台挂机运行中";

    private PowerManager.WakeLock wakeLock;

    static boolean isRunning() {
        return active;
    }

    static void start(Context ctx, String text) {
        if (text != null && text.length() > 0) lastText = text;
        Intent intent = new Intent(ctx, BotService.class);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(intent);
        else ctx.startService(intent);
    }

    static void stop(Context ctx) {
        try {
            ctx.stopService(new Intent(ctx, BotService.class));
        } catch (Exception ignored) { }
    }

    static void updateNotification(Context ctx, String text) {
        if (text != null && text.length() > 0) lastText = text;
        if (!active) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTIFY_ID, buildNotification(ctx, lastText));
        } catch (Exception ignored) { }
    }

    static Notification buildNotification(Context ctx, String text) {
        ensureChannel(ctx);
        Intent open = new Intent(ctx, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
        PendingIntent pi = PendingIntent.getActivity(
            ctx, 0, open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        int icon = ctx.getResources().getIdentifier("ic_stat_bot", "drawable", ctx.getPackageName());
        if (icon == 0) icon = android.R.drawable.stat_sys_download;
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) b = new Notification.Builder(ctx, CHANNEL_ID);
        else b = new Notification.Builder(ctx);
        b.setSmallIcon(icon)
            .setContentTitle("地狱之门挂机 · 后台运行中")
            .setContentText(text)
            .setContentIntent(pi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setDefaults(Notification.DEFAULT_ALL);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH);
        return b.build();
    }

    static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (nm.getNotificationChannel(CHANNEL_ID) != null) return;
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "后台挂机提醒", NotificationManager.IMPORTANCE_HIGH
            );
            ch.setDescription("后台挂机运行状态和提醒");
            ch.setShowBadge(false);
            ch.enableVibration(true);
            nm.createNotificationChannel(ch);
        } catch (Exception ignored) { }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        active = true;
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dybot:background");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        } catch (Exception ignored) { }
        try {
            Notification n = buildNotification(this, lastText);
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFY_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(NOTIFY_ID, n);
            }
        } catch (Exception ignored) { }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null) {
            String text = intent.getStringExtra("text");
            if (text != null && text.length() > 0) lastText = text;
        }
        updateNotification(this, lastText);
        /* 系统因内存压力回收服务时自动重建；用户主动退出仍由 stop() / onTaskRemoved() 停止。 */
        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        active = false;
        if (wakeLock != null) {
            try {
                if (wakeLock.isHeld()) wakeLock.release();
            } catch (Exception ignored) { }
            wakeLock = null;
        }
        try {
            stopForeground(true);
        } catch (Exception ignored) { }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
