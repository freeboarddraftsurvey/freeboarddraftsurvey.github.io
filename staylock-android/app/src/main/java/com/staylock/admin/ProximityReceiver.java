package com.staylock.admin;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Door nearby (StayLock Key): the phone itself watches for the guest's lock (low power, even when the app is closed).
 * When the guest comes close, a pop-up shows "You're at Room 807 · OPEN".
 */
public class ProximityReceiver extends BroadcastReceiver {
    static final String CH = "door_nearby";
    static final int NOTE = 809;

    private static PendingIntent pi(Context c) {
        int f = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);   // the phone adds the scan results
        return PendingIntent.getBroadcast(c, 3, new Intent(c, ProximityReceiver.class).setAction("com.staylock.DOOR_NEARBY"), f);
    }

    /** start or stop watching for the doors of the stay */
    static void watch(Context c) {
        if (Build.VERSION.SDK_INT < 26 || !BuildConfig.GUEST) return;
        try {
            BluetoothManager bm = (BluetoothManager) c.getSystemService(Context.BLUETOOTH_SERVICE);
            BluetoothAdapter ad = bm == null ? null : bm.getAdapter();
            BluetoothLeScanner sc = ad == null || !ad.isEnabled() ? null : ad.getBluetoothLeScanner();
            if (sc == null) return;
            try { sc.stopScan(pi(c)); } catch (Exception ignored) {}
            JSONArray keys = QuickOpen.enabled(c) ? QuickOpen.validKeys(c) : new JSONArray();
            List<ScanFilter> fl = new ArrayList<>();
            for (int i = 0; i < keys.length(); i++) {
                String mac = keys.optJSONObject(i).optString("mac", "").toUpperCase();
                if (BluetoothAdapter.checkBluetoothAddress(mac)) fl.add(new ScanFilter.Builder().setDeviceAddress(mac).build());
            }
            if (fl.isEmpty()) return;
            ScanSettings st = new ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_POWER).build();
            sc.startScan(fl, st, pi(c));
        } catch (Exception ignored) {}   // no permission / Bluetooth off: nothing to watch now
    }

    @Override
    public void onReceive(Context c, Intent intent) {
        if (!BuildConfig.GUEST || Build.VERSION.SDK_INT < 26) return;
        ArrayList<ScanResult> res = intent.getParcelableArrayListExtra(BluetoothLeScanner.EXTRA_LIST_SCAN_RESULT);
        if (res == null || res.isEmpty()) return;
        JSONArray keys = QuickOpen.validKeys(c);
        SharedPreferences p = c.getSharedPreferences("staylock_keys", Context.MODE_PRIVATE);
        for (ScanResult r : res) {
            if (r.getDevice() == null || r.getRssi() < -85) continue;
            String mac = r.getDevice().getAddress();
            for (int i = 0; i < keys.length(); i++) {
                JSONObject k = keys.optJSONObject(i);
                if (!mac.equalsIgnoreCase(k.optString("mac", ""))) continue;
                long last = p.getLong("near_" + mac, 0);
                if (System.currentTimeMillis() - last < 10 * 60000) return;   // once every 10 minutes per door
                p.edit().putLong("near_" + mac, System.currentTimeMillis()).apply();
                pop(c, k.optString("door", "your door"), i);
                return;
            }
        }
    }

    private static void pop(Context c, String door, int idx) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CH, "Door nearby", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("Pop-up with an OPEN button when you come to your door");
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(c, QuickOpen.class).putExtra("i", idx);
        PendingIntent op = PendingIntent.getForegroundService(c, 200 + idx, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new Notification.Builder(c, CH)
            .setSmallIcon(R.drawable.ic_stat_key)
            .setContentTitle("🔓 You're at " + door)
            .setContentText("Tap OPEN to open the door")
            .setCategory(Notification.CATEGORY_CALL)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setAutoCancel(true).setTimeoutAfter(120000)
            .setContentIntent(op)
            .addAction(new Notification.Action.Builder(null, "OPEN", op).build())
            .build();
        nm.notify(NOTE, n);
    }
}
