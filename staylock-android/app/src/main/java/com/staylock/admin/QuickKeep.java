package com.staylock.admin;

import android.app.Notification;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * Keeps the Quick open notification (OPEN button) on the phone during the stay, even when the app is closed.
 * It is a foreground service, so the phone does not remove it when the app is swiped away.
 * It stops by itself when the stay has no valid key any more.
 */
public class QuickKeep extends Service {
    private final android.os.Handler ui = new android.os.Handler(android.os.Looper.getMainLooper());
    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification n = QuickOpen.build(this);
        if (n == null) { stopSelf(); return START_NOT_STICKY; }
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(QuickOpen.NOTE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(QuickOpen.NOTE_ID, n);
        } catch (Exception e) { stopSelf(); return START_NOT_STICKY; }
        long end = QuickOpen.endTime(this);   // at check-out: remove the notification and stop
        ui.removeCallbacksAndMessages(null);
        if (end > 0) ui.postDelayed(() -> QuickOpen.refresh(getApplicationContext()), Math.max(5000, end - System.currentTimeMillis() + 5000));
        return START_STICKY;   // if the phone stops it, Android starts it again
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
