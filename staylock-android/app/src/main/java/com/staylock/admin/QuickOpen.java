package com.staylock.admin;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import androidx.core.content.ContextCompat;

import com.ttlock.bl.sdk.api.TTLockClient;
import com.ttlock.bl.sdk.callback.ControlLockCallback;
import com.ttlock.bl.sdk.constant.ControlAction;
import com.ttlock.bl.sdk.entity.ControlLockResult;
import com.ttlock.bl.sdk.entity.LockError;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Locale;

/**
 * Quick open (StayLock Key, guests): a notification with an OPEN button for each door of the stay.
 * Tapping OPEN opens the door by Bluetooth with the phone key saved on the phone, without opening the app.
 * It shows only during the stay and goes away by itself at check-out.
 */
public class QuickOpen extends Service {
    static final String CHANNEL = "quick_open", CHANNEL_BUSY = "quick_open_busy";
    static final int NOTE_ID = 807, BUSY_ID = 808;

    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences("staylock_keys", Context.MODE_PRIVATE); }

    static boolean enabled(Context c) { return prefs(c).getBoolean("quick_open", true); }
    static void setEnabled(Context c, boolean on) { prefs(c).edit().putBoolean("quick_open", on).apply(); refresh(c); }

    /** the guest keys that still work now */
    static JSONArray validKeys(Context c) {
        JSONArray out = new JSONArray();
        try {
            JSONArray all = new JSONArray(prefs(c).getString("k_guest", "[]"));
            long now = System.currentTimeMillis();
            for (int i = 0; i < all.length(); i++) {
                JSONObject k = all.getJSONObject(i);
                if (k.optString("lockData", "").isEmpty()) continue;
                long to = parseTime(k.optString("to", ""));
                if (to > 0 && to < now) continue;
                out.put(k);
            }
        } catch (Exception ignored) {}
        return out;
    }

    static long parseTime(String iso) {
        if (iso == null || iso.isEmpty()) return 0;
        String[] f = {"yyyy-MM-dd'T'HH:mm:ss.SSSXXX", "yyyy-MM-dd'T'HH:mm:ssXXX", "yyyy-MM-dd'T'HH:mm:ss.SSSX", "yyyy-MM-dd'T'HH:mm:ssX"};
        String s = iso.replace(" ", "T");
        for (String p : f) { try { return new SimpleDateFormat(p, Locale.US).parse(s).getTime(); } catch (Exception ignored) {} }
        return 0;
    }

    private static void channels(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Quick open", NotificationManager.IMPORTANCE_DEFAULT);
        ch.setDescription("OPEN button for your door during your stay");
        ch.setSound(null, null); ch.enableVibration(false); ch.setShowBadge(false);
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);
        NotificationChannel busy = new NotificationChannel(CHANNEL_BUSY, "Opening the door", NotificationManager.IMPORTANCE_LOW);
        busy.setSound(null, null); busy.setShowBadge(false);
        nm.createNotificationChannel(busy);
    }

    private static boolean canNotify(Context c) {
        return Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(c, "android.permission.POST_NOTIFICATIONS") == PackageManager.PERMISSION_GRANTED;
    }

    /** show, update or remove the OPEN notification (kept by the QuickKeep service, so closing the app does not remove it) */
    static void refresh(Context c) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        Notification n = build(c);
        schedule(c, validKeys(c).length() > 0);
        ProximityReceiver.watch(c);   // pop-up when the guest comes to the door
        shortcuts(c);                 // long-press app icon: "Open Room 807"
        if (n == null) { try { c.stopService(new Intent(c, QuickKeep.class)); } catch (Exception ignored) {} nm.cancel(NOTE_ID); return; }
        try {
            Intent k = new Intent(c, QuickKeep.class);
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(k); else c.startService(k);
        } catch (Exception e) { nm.notify(NOTE_ID, n); }   // phone did not allow the service right now: plain notification
    }

    /** the OPEN notification, or null when there is nothing to show */
    static Notification build(Context c) {
        JSONArray keys = validKeys(c);
        if (!BuildConfig.GUEST || !enabled(c) || keys.length() == 0 || !canNotify(c)) return null;
        channels(c);
        Intent app = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        Notification.Builder b = (Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, CHANNEL) : new Notification.Builder(c))
            .setSmallIcon(R.drawable.ic_stat_key)
            .setContentTitle(keys.length() == 1 ? keys.optJSONObject(0).optString("door", "Your door") : "Your door keys")
            .setContentText("Tap OPEN near the door · Bluetooth, no internet needed")
            .setContentIntent(PendingIntent.getActivity(c, 0, app, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
            .setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_STATUS)
            .setDeleteIntent(PendingIntent.getBroadcast(c, 1, new Intent(c, QuickOpenReceiver.class).setAction(QuickOpenReceiver.REFRESH), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));   // swiped away: show it again
        long end = 0;
        for (int i = 0; i < keys.length() && i < 3; i++) {
            JSONObject k = keys.optJSONObject(i);
            Intent open = new Intent(c, QuickOpen.class).putExtra("i", i);
            PendingIntent pi = Build.VERSION.SDK_INT >= 26
                ? PendingIntent.getForegroundService(c, 100 + i, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT)
                : PendingIntent.getService(c, 100 + i, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            String door = k.optString("door", "Door");
            b.addAction(new Notification.Action.Builder(null, keys.length() == 1 ? "OPEN" : "OPEN " + door, pi).build());
            long to = parseTime(k.optString("to", ""));
            if (to > end) end = to;
        }
        return b.build();   // QuickKeep removes it at check-out
    }

    // ---------- home screen "Open door" buttons ----------
    static Intent doorIntent(Context c, String door) {
        return new Intent(c, OpenDoorActivity.class).setAction("com.staylock.OPEN_DOOR").putExtra("door", door).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }
    static androidx.core.content.pm.ShortcutInfoCompat shortcut(Context c, String door) {
        return new androidx.core.content.pm.ShortcutInfoCompat.Builder(c, "door_" + Integer.toHexString(door.hashCode()))
            .setShortLabel(("Open " + door).length() > 24 ? door : "Open " + door).setLongLabel("Open " + door)
            .setIcon(androidx.core.graphics.drawable.IconCompat.createWithResource(c, R.drawable.ic_shortcut_open))
            .setIntent(doorIntent(c, door)).build();
    }
    /** long-press the app icon: one "Open ..." per door of the stay (removed when the stay ends) */
    static void shortcuts(Context c) {
        if (!BuildConfig.GUEST) return;
        try {
            JSONArray keys = validKeys(c); java.util.List<androidx.core.content.pm.ShortcutInfoCompat> L = new java.util.ArrayList<>();
            for (int i = 0; i < keys.length() && i < 4; i++) L.add(shortcut(c, keys.optJSONObject(i).optString("door", "Door")));
            if (L.isEmpty()) androidx.core.content.pm.ShortcutManagerCompat.removeAllDynamicShortcuts(c);
            else androidx.core.content.pm.ShortcutManagerCompat.setDynamicShortcuts(c, L);
        } catch (Exception ignored) {}
    }
    /** ask the home screen to add a big "Open door" button for each door (the phone shows "Add") */
    static int pinShortcuts(Context c) {
        int n = 0;
        try {
            if (!androidx.core.content.pm.ShortcutManagerCompat.isRequestPinShortcutSupported(c)) return -1;
            JSONArray keys = validKeys(c);
            for (int i = 0; i < keys.length() && i < 4; i++) { if (androidx.core.content.pm.ShortcutManagerCompat.requestPinShortcut(c, shortcut(c, keys.optJSONObject(i).optString("door", "Door")), null)) n++; }
        } catch (Exception ignored) {}
        return n;
    }

    /** the latest check-out time of the saved keys (0 = unknown) */
    static long endTime(Context c) {
        JSONArray keys = validKeys(c); long end = 0;
        for (int i = 0; i < keys.length(); i++) { long t = parseTime(keys.optJSONObject(i).optString("to", "")); if (t > end) end = t; }
        return end;
    }

    /** every 30 minutes during a stay: put the notification back if it is gone, and check the booking */
    static void schedule(Context c, boolean on) {
        android.app.AlarmManager am = (android.app.AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        PendingIntent pi = PendingIntent.getBroadcast(c, 2, new Intent(c, QuickOpenReceiver.class).setAction(QuickOpenReceiver.REFRESH), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        if (am == null) return;
        if (on && BuildConfig.GUEST) am.setInexactRepeating(android.app.AlarmManager.ELAPSED_REALTIME, android.os.SystemClock.elapsedRealtime() + 1800000L, 1800000L, pi);
        else am.cancel(pi);
    }

    // ---------- the OPEN button: a short service that opens the door by Bluetooth ----------
    private final Handler ui = new Handler(Looper.getMainLooper());
    private boolean done = false;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        channels(this);
        int i = intent == null ? 0 : intent.getIntExtra("i", 0);
        JSONObject k = validKeys(this).optJSONObject(i);
        String door = k == null ? "your door" : k.optString("door", "your door");
        Notification busy = (Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL_BUSY) : new Notification.Builder(this))
            .setSmallIcon(R.drawable.ic_stat_key).setContentTitle("Opening " + door + "…").setContentText("Keep the phone near the door").build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(BUSY_ID, busy, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
        else startForeground(BUSY_ID, busy);
        done = false;
        if (k == null) { finish("Your key has ended", false, door); return START_NOT_STICKY; }
        boolean perm = Build.VERSION.SDK_INT < 31 ? ContextCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            : ContextCompat.checkSelfPermission(this, android.Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        if (!perm) { finish("Open the app once and allow Nearby devices", false, door); return START_NOT_STICKY; }
        try {
            TTLockClient.getDefault().prepareBTService(getApplicationContext());
            if (!TTLockClient.getDefault().isBLEEnabled(this)) { finish("Bluetooth is OFF. Turn it on, then tap OPEN again", false, door); return START_NOT_STICKY; }
            final String name = door;
            TTLockClient.getDefault().controlLock(ControlAction.UNLOCK, k.optString("lockData"), new ControlLockCallback() {
                @Override public void onControlLockSuccess(ControlLockResult result) { ui.post(() -> finish(name + " is open: push or turn the handle", true, name)); }
                @Override public void onFail(LockError error) { ui.post(() -> finish("Could not open " + name + ". Stand closer and tap OPEN again", false, name)); }
            });
            ui.postDelayed(() -> finish("The lock did not answer. Stand closer and tap OPEN again", false, name), 20000);
        } catch (Exception e) { finish("Could not open: " + e.getMessage(), false, door); }
        return START_NOT_STICKY;
    }

    private void finish(String text, boolean ok, String door) {
        if (done) return;
        done = true;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        Notification res = (Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL_BUSY) : new Notification.Builder(this))
            .setSmallIcon(R.drawable.ic_stat_key).setContentTitle(ok ? "✓ Opened" : "Not opened").setContentText(text)
            .setTimeoutAfter(ok ? 6000 : 12000).build();
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_DETACH); else stopForeground(false);
        nm.notify(BUSY_ID, res);
        refresh(this);
        stopSelf();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
