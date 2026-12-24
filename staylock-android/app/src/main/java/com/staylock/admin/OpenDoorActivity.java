package com.staylock.admin;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;

import androidx.core.content.ContextCompat;

import com.ttlock.bl.sdk.api.TTLockClient;
import com.ttlock.bl.sdk.callback.ControlLockCallback;
import com.ttlock.bl.sdk.constant.ControlAction;
import com.ttlock.bl.sdk.entity.ControlLockResult;
import com.ttlock.bl.sdk.entity.LockError;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Home screen "Open door" button (StayLock Key): one tap opens the door by Bluetooth.
 * No app screen: only a small "Opening…" / "Opened" message. Works with no internet.
 */
public class OpenDoorActivity extends Activity {
    private final Handler ui = new Handler(Looper.getMainLooper());
    private boolean done = false;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        String door = getIntent() == null ? "" : getIntent().getStringExtra("door");
        JSONObject k = null;
        JSONArray keys = QuickOpen.validKeys(this);
        for (int i = 0; i < keys.length(); i++) if (keys.optJSONObject(i).optString("door", "").equals(door)) k = keys.optJSONObject(i);
        if (k == null) { say("Your key for " + (door == null || door.isEmpty() ? "this door" : door) + " has ended. Thank you for staying with us!"); finish(); return; }
        boolean perm = Build.VERSION.SDK_INT < 31 ? ContextCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            : ContextCompat.checkSelfPermission(this, android.Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        if (!perm) { startActivity(new Intent(this, MainActivity.class)); say("Allow Nearby devices once, then tap the button again"); finish(); return; }
        TTLockClient.getDefault().prepareBTService(getApplicationContext());
        if (!TTLockClient.getDefault().isBLEEnabled(this)) { TTLockClient.getDefault().requestBleEnable(this); say("Turn on Bluetooth, then tap the button again"); finish(); return; }
        final String name = door;
        say("Opening " + name + "…");
        TTLockClient.getDefault().controlLock(ControlAction.UNLOCK, k.optString("lockData"), new ControlLockCallback() {
            @Override public void onControlLockSuccess(ControlLockResult r) { DoorLog.add(getApplicationContext(), name, true, ""); ui.post(() -> end("✓ " + name + " is open")); }
            @Override public void onFail(LockError e) { DoorLog.add(getApplicationContext(), name, false, e == null ? "" : e.getDescription()); ui.post(() -> end("Could not open " + name + ". Stand closer and try again")); }
        });
        ui.postDelayed(() -> end("The lock did not answer. Stand closer and try again"), 20000);
    }

    private void end(String msg) { if (done) return; done = true; say(msg); finish(); }
    private void say(String msg) { Toast.makeText(getApplicationContext(), msg, Toast.LENGTH_LONG).show(); }
}
