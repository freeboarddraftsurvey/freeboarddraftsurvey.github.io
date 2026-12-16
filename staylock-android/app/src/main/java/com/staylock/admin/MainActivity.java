package com.staylock.admin;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.ttlock.bl.sdk.api.ExtendedBluetoothDevice;
import com.ttlock.bl.sdk.api.TTLockClient;
import com.ttlock.bl.sdk.callback.ControlLockCallback;
import com.ttlock.bl.sdk.callback.InitLockCallback;
import com.ttlock.bl.sdk.callback.ResetLockCallback;
import com.ttlock.bl.sdk.callback.ScanLockCallback;
import com.ttlock.bl.sdk.constant.ControlAction;
import com.ttlock.bl.sdk.entity.ControlLockResult;
import com.ttlock.bl.sdk.entity.LockError;

import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;

/**
 * StayLock admin app.
 * Shows the StayLock admin web app (same as the website) and gives it
 * Bluetooth lock powers through window.StayLockNative:
 *   isNative()            -> "1"
 *   startScan()           -> events {type:"scan", mac, name, settingMode}
 *   stopScan()
 *   initLock(mac)         -> events {type:"init", ok, lockData | error}
 *   unlock(lockData)      -> events {type:"unlock", ok | error}
 *   resetLock(lockData, mac) -> events {type:"reset", ok | error}
 * Events arrive in the page as window.StayLockEvent(json).
 */
public class MainActivity extends AppCompatActivity {

    private static final String APP_URL = "https://freeboarddraftsurvey.github.io/staylock/admin.html?app=1";
    private static final int REQ_BT = 41;

    private WebView web;
    private final Map<String, ExtendedBluetoothDevice> found = new HashMap<>();
    private boolean scanAfterPermission = false;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        TTLockClient.getDefault().prepareBTService(getApplicationContext());

        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setUserAgentString(s.getUserAgentString() + " StayLockApp/" + BuildConfig.VERSION_NAME);
        web.setWebViewClient(new WebViewClient());
        web.setWebChromeClient(new WebChromeClient());
        web.addJavascriptInterface(new Bridge(), "StayLockNative");
        web.loadUrl(APP_URL + "&t=" + System.currentTimeMillis());
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        try { TTLockClient.getDefault().stopScanLock(); } catch (Exception ignored) {}
        try { TTLockClient.getDefault().stopBTService(); } catch (Exception ignored) {}
        super.onDestroy();
    }

    // ---------- send an event to the page ----------
    private void emit(JSONObject o) {
        final String js = "window.StayLockEvent && window.StayLockEvent(" + JSONObject.quote(o.toString()) + ")";
        runOnUiThread(() -> web.evaluateJavascript(js, null));
    }
    private void emitError(String type, String msg) {
        try { JSONObject o = new JSONObject(); o.put("type", type); o.put("ok", false); o.put("error", msg); emit(o); } catch (Exception ignored) {}
    }

    // ---------- permissions ----------
    private String[] neededPerms() {
        if (Build.VERSION.SDK_INT >= 31) {
            return new String[]{Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT};
        }
        return new String[]{Manifest.permission.ACCESS_FINE_LOCATION};
    }
    private boolean hasPerms() {
        for (String p : neededPerms()) {
            if (ContextCompat.checkSelfPermission(this, p) != PackageManager.PERMISSION_GRANTED) return false;
        }
        return true;
    }

    @Override
    public void onRequestPermissionsResult(int code, @NonNull String[] perms, @NonNull int[] res) {
        super.onRequestPermissionsResult(code, perms, res);
        if (code != REQ_BT) return;
        if (hasPerms()) {
            if (scanAfterPermission) doScan();
        } else {
            emitError("scan", "Bluetooth permission was not allowed. Allow 'Nearby devices' for StayLock in phone Settings.");
        }
        scanAfterPermission = false;
    }

    private void doScan() {
        if (!TTLockClient.getDefault().isBLEEnabled(this)) {
            TTLockClient.getDefault().requestBleEnable(this);
            emitError("scan", "Bluetooth is OFF. Turn it on, then try again.");
            return;
        }
        found.clear();
        TTLockClient.getDefault().startScanLock(new ScanLockCallback() {
            @Override
            public void onScanLockSuccess(ExtendedBluetoothDevice device) {
                if (device == null || device.getAddress() == null) return;
                found.put(device.getAddress(), device);
                try {
                    JSONObject o = new JSONObject();
                    o.put("type", "scan");
                    o.put("mac", device.getAddress());
                    o.put("name", device.getName() == null ? "" : device.getName());
                    o.put("settingMode", device.isSettingMode());
                    emit(o);
                } catch (Exception ignored) {}
            }
            @Override
            public void onFail(LockError error) {
                emitError("scan", error == null ? "Scan failed" : error.getDescription());
            }
        });
    }

    // ---------- the bridge the web page calls ----------
    private class Bridge {
        @JavascriptInterface
        public String isNative() { return "1"; }

        @JavascriptInterface
        public String version() { return BuildConfig.VERSION_NAME; }

        @JavascriptInterface
        public void startScan() {
            runOnUiThread(() -> {
                if (!hasPerms()) {
                    scanAfterPermission = true;
                    ActivityCompat.requestPermissions(MainActivity.this, neededPerms(), REQ_BT);
                } else {
                    doScan();
                }
            });
        }

        @JavascriptInterface
        public void stopScan() {
            runOnUiThread(() -> { try { TTLockClient.getDefault().stopScanLock(); } catch (Exception ignored) {} });
        }

        @JavascriptInterface
        public void initLock(final String mac) {
            runOnUiThread(() -> {
                ExtendedBluetoothDevice d = found.get(mac);
                if (d == null) { emitError("init", "Lock not found. Wake the keypad and search again."); return; }
                try { TTLockClient.getDefault().stopScanLock(); } catch (Exception ignored) {}
                TTLockClient.getDefault().initLock(d, new InitLockCallback() {
                    @Override
                    public void onInitLockSuccess(String lockData) {
                        try {
                            JSONObject o = new JSONObject();
                            o.put("type", "init"); o.put("ok", true); o.put("mac", mac); o.put("lockData", lockData);
                            emit(o);
                        } catch (Exception ignored) {}
                    }
                    @Override
                    public void onFail(LockError error) {
                        emitError("init", error == null ? "Pairing failed" : error.getDescription());
                    }
                });
            });
        }

        @JavascriptInterface
        public void resetLock(final String lockData, final String mac) {
            runOnUiThread(() -> TTLockClient.getDefault().resetLock(lockData, mac, new ResetLockCallback() {
                @Override
                public void onResetLockSuccess() {
                    try { JSONObject o = new JSONObject(); o.put("type", "reset"); o.put("ok", true); emit(o); } catch (Exception ignored) {}
                }
                @Override
                public void onFail(LockError error) {
                    emitError("reset", error == null ? "Could not reset the lock" : error.getDescription());
                }
            }));
        }

        @JavascriptInterface
        public void unlock(final String lockData) {
            runOnUiThread(() -> TTLockClient.getDefault().controlLock(ControlAction.UNLOCK, lockData, new ControlLockCallback() {
                @Override
                public void onControlLockSuccess(ControlLockResult result) {
                    try { JSONObject o = new JSONObject(); o.put("type", "unlock"); o.put("ok", true); emit(o); } catch (Exception ignored) {}
                }
                @Override
                public void onFail(LockError error) {
                    emitError("unlock", error == null ? "Could not open" : error.getDescription());
                }
            }));
        }
    }
}
