package com.staylock.admin;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.ValueCallback;
import android.net.Uri;
import android.provider.MediaStore;
import androidx.core.content.FileProvider;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceError;
import android.content.SharedPreferences;
import android.content.Intent;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;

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

import com.ttlock.bl.sdk.gateway.api.GatewayClient;
import com.ttlock.bl.sdk.gateway.callback.ConnectCallback;
import com.ttlock.bl.sdk.gateway.callback.InitGatewayCallback;
import com.ttlock.bl.sdk.gateway.callback.ScanGatewayCallback;
import com.ttlock.bl.sdk.gateway.callback.ScanWiFiByGatewayCallback;
import com.ttlock.bl.sdk.gateway.model.ConfigureGatewayInfo;
import com.ttlock.bl.sdk.gateway.model.DeviceInfo;
import com.ttlock.bl.sdk.gateway.model.GatewayError;
import com.ttlock.bl.sdk.gateway.model.WiFi;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.List;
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
 *   startGatewayScan()    -> events {type:"gwscan", mac, name, rssi, settingMode}
 *   stopGatewayScan()
 *   connectGateway(mac)   -> events {type:"gwconn", ok}, then {type:"gwwifi", list:[ssid]}
 *   initGateway(mac, ssid, wifiPwd, uid, md5Pwd) -> events {type:"gwinit", ok, modelNum, hardwareRevision | error}
 * Events arrive in the page as window.StayLockEvent(json).
 */
public class MainActivity extends AppCompatActivity {

    private static final String APP_URL = BuildConfig.APP_URL;   // admin app or guest app (StayLock Key), see build.gradle
    private static final int REQ_BT = 41, REQ_NOTE = 42;
    private static final String OFFLINE_URL = "file:///android_asset/offline.html";

    private WebView web;
    private final Map<String, ExtendedBluetoothDevice> found = new HashMap<>();
    private final Map<String, ExtendedBluetoothDevice> gwFound = new HashMap<>();
    private boolean scanAfterPermission = false, gwScanAfterPermission = false, gwIniting = false;
    private String unlockAfterPermission = null;   // guest/staff tapped OPEN before allowing Bluetooth
    // auto-unlock: only while the app is open on that door, phone very close, once per approach
    private String autoMac = null, autoData = null;
    private int autoRssi = -62;
    private boolean autoArmed = true, autoBusy = false, autoScanning = false;
    private final android.os.Handler ui = new android.os.Handler(android.os.Looper.getMainLooper());

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        TTLockClient.getDefault().prepareBTService(getApplicationContext());
        GatewayClient.getDefault().prepareBTService(getApplicationContext());

        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setUserAgentString(s.getUserAgentString() + " StayLockApp/" + BuildConfig.VERSION_NAME);
        // safety: no phone files for web pages, no http, no remote debugging
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setGeolocationEnabled(true);
        WebView.setWebContentsDebuggingEnabled(false);
        // no internet: show the built-in offline door page (opens with the keys saved on this phone, by Bluetooth)
        web.setWebViewClient(new WebViewClient() {
            // maps, phone, WhatsApp, Facebook and other sites open in their own app (not inside the key app)
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                return req != null && openOutside(req.getUrl().toString());
            }
            @Override
            public void onPageStarted(WebView v, String url, android.graphics.Bitmap icon) {
                trustedPage = isOurs(url);   // only our own pages may use the keys and the lock
                super.onPageStarted(v, url, icon);
            }
            @Override
            public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
                if (req != null && req.isForMainFrame()) { if (!loadSavedPage()) v.loadUrl(OFFLINE_URL); }
            }
            @Override
            public void onPageFinished(WebView v, String url) {
                // online: keep a copy of the app page on the phone, so the same screens open with no internet
                if (url != null && url.startsWith("https://") && (url.contains("admin.html") || url.contains("guest.html")) && online()) savePage(url);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            // <input type="file">: selfie for time in, photos and files in messages
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCb != null) fileCb.onReceiveValue(null);
                fileCb = cb; camUri = null;
                boolean image = false;
                for (String t : p.getAcceptTypes()) if (t != null && t.startsWith("image")) image = true;
                Intent cam = null;
                if (image) {
                    try {
                        File dir = new File(getCacheDir(), "cam"); dir.mkdirs();
                        camUri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".files", new File(dir, "shot_" + System.currentTimeMillis() + ".jpg"));
                        cam = new Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, camUri)
                            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        if (p.isCaptureEnabled()) {   // selfie: ask for the front camera (most phones honour one of these)
                            cam.putExtra("android.intent.extras.CAMERA_FACING", 1);
                            cam.putExtra("android.intent.extras.LENS_FACING_FRONT", 1);
                            cam.putExtra("android.intent.extra.USE_FRONT_CAMERA", true);
                        }
                    } catch (Exception e) { cam = null; camUri = null; }
                }
                Intent go;
                if (cam != null && p.isCaptureEnabled()) go = cam;
                else {
                    Intent pick;
                    try { pick = p.createIntent(); } catch (Exception e) { pick = new Intent(Intent.ACTION_GET_CONTENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE); }
                    go = Intent.createChooser(pick, "Choose");
                    if (cam != null) go.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{cam});
                }
                try { startActivityForResult(go, REQ_FILE); }
                catch (Exception e) { fileCb.onReceiveValue(null); fileCb = null; camUri = null; }
                return true;
            }
        });
        web.addJavascriptInterface(new Bridge(), "StayLockNative");
        if (BuildConfig.GUEST) QuickOpen.refresh(this);   // show / hide the OPEN notification for the stay
        if (!online() && loadSavedPage()) return;   // no internet: the same app screens, saved on this phone
        String hand = BuildConfig.GUEST ? signInQuery(getIntent() == null ? null : getIntent().getDataString()) : null;
        web.loadUrl(APP_URL + (hand != null ? "&" + hand : "") + "&t=" + System.currentTimeMillis());
    }

    // ---------- sign in by itself: "Open in the app" link, or the key link copied on the web page before the download ----------
    /** "code=…&s=…" (share code) or "code=…&e=…" from our key link; null if it is not one */
    static String signInQuery(String link) {
        if (link == null) return null;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?:staylockkey://open|https://book\\.8hostel\\.com/staylock/guest\\.html)\\?(code=[A-Za-z0-9-]{1,30}&(?:s=[A-Za-z0-9]{8}|e=[^&\\s]{3,120}))").matcher(link.trim());
        return m.find() ? m.group(1) : null;
    }
    boolean clipChecked = false;
    @Override
    public void onWindowFocusChanged(boolean focus) {
        super.onWindowFocusChanged(focus);
        if (!focus || clipChecked || !BuildConfig.GUEST || web == null) return;
        clipChecked = true;
        if (!keyStore().getString("g_code", "").isEmpty()) return;   // already signed in
        try {
            android.content.ClipboardManager cm = (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (cm == null || !cm.hasPrimaryClip() || cm.getPrimaryClip().getItemCount() == 0) return;
            CharSequence t = cm.getPrimaryClip().getItemAt(0).getText();
            String q = signInQuery(t == null ? null : t.toString());
            if (q != null && online()) web.loadUrl(APP_URL + "&" + q + "&t=" + System.currentTimeMillis());
        } catch (Exception ignored) { }
    }
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        String q = BuildConfig.GUEST && intent != null ? signInQuery(intent.getDataString()) : null;
        if (q != null && web != null) web.loadUrl(APP_URL + "&" + q + "&t=" + System.currentTimeMillis());
    }

    volatile boolean trustedPage = true;
    static boolean isOurs(String url) {
        if (url == null) return false;
        String u = url.toLowerCase();
        return u.startsWith("https://book.8hostel.com/") || u.startsWith("https://freeboarddraftsurvey.github.io/") || u.startsWith("file:///android_asset/");
    }
    /** true = opened in another app; our own pages and the payment page stay inside */
    boolean openOutside(String url) {
        if (url == null) return false;
        String u = url.toLowerCase();
        boolean ours = u.startsWith("https://book.8hostel.com") || u.startsWith("https://freeboarddraftsurvey.github.io")
                || u.contains("xendit.co") || u.contains(".supabase.co") || u.startsWith("file:") || u.startsWith("data:") || u.startsWith("about:");
        if (ours) return false;
        try {
            Intent i;
            if (u.startsWith("intent:")) i = Intent.parseUri(url, Intent.URI_INTENT_SCHEME);
            else i = new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception e) {
            try { startActivity(new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url.replaceFirst("^intent:", "https:"))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); } catch (Exception ignored) { }
        }
        return true;
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() { super.onPause(); autoStop(); }   // never scan when the app is not on screen

    @Override
    protected void onResume() { super.onResume(); if (autoMac != null) autoScan(); }

    @Override
    protected void onDestroy() {
        try { TTLockClient.getDefault().stopScanLock(); } catch (Exception ignored) {}
        try { TTLockClient.getDefault().stopBTService(); } catch (Exception ignored) {}
        try { GatewayClient.getDefault().stopScanGateway(); } catch (Exception ignored) {}
        super.onDestroy();
    }

    // ask once: do not let battery saving stop the app (so the OPEN notification stays when the app is closed)
    private void askBattery() {
        try {
            if (!BuildConfig.GUEST || keyStore().getBoolean("asked_battery", false)) return;
            android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && pm.isIgnoringBatteryOptimizations(getPackageName())) return;
            keyStore().edit().putBoolean("asked_battery", true).apply();
            startActivity(new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, android.net.Uri.parse("package:" + getPackageName())));
        } catch (Exception ignored) {}
    }

    // Android 13+: ask once to show notifications (for the Quick open OPEN button)
    private void askNotify() {
        if (BuildConfig.GUEST && Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this, "android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED)
            ActivityCompat.requestPermissions(this, new String[]{"android.permission.POST_NOTIFICATIONS"}, REQ_NOTE);
    }

    private boolean online() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            NetworkCapabilities nc = cm == null ? null : cm.getNetworkCapabilities(cm.getActiveNetwork());
            return nc != null && nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        } catch (Exception e) { return true; }
    }
    // ---------- the app page saved on this phone (for no internet) ----------
    private File pageFile() { return new File(getFilesDir(), "app_page.html"); }
    private void savePage(final String url) {
        final String clean = url.replaceAll("[&?]t=\\d+", "");
        keyStore().edit().putString("last_url", clean).apply();
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(clean).openConnection();
                c.setConnectTimeout(8000); c.setReadTimeout(15000); c.setUseCaches(false);
                if (c.getResponseCode() != 200) return;
                InputStream in = c.getInputStream(); ByteArrayOutputStream b = new ByteArrayOutputStream(); byte[] buf = new byte[16384]; int n;
                while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
                in.close();
                if (b.size() < 2000) return;
                File tmp = new File(getFilesDir(), "app_page.tmp");
                FileOutputStream out = new FileOutputStream(tmp); b.writeTo(out); out.close();
                tmp.renameTo(pageFile());
            } catch (Exception ignored) {}
        }).start();
    }
    private boolean loadSavedPage() {
        try {
            File f = pageFile(); if (!f.exists()) return false;
            FileInputStream in = new FileInputStream(f); byte[] all = new byte[(int) f.length()]; int off = 0, n;
            while (off < all.length && (n = in.read(all, off, all.length - off)) > 0) off += n;
            in.close();
            String base = keyStore().getString("last_url", APP_URL);   // same address as online, so sign-in and saved data are the same
            web.loadDataWithBaseURL(base, new String(all, StandardCharsets.UTF_8), "text/html", "UTF-8", null);
            return true;
        } catch (Exception e) { return false; }
    }

    // keys saved on this phone for offline Bluetooth open (private to this app)
    private SharedPreferences keyStore() { return getSharedPreferences("staylock_keys", MODE_PRIVATE); }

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

    private ValueCallback<Uri[]> fileCb;
    private Uri camUri;
    private static final int REQ_FILE = 7301;

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != REQ_FILE || fileCb == null) return;
        Uri[] out = null;
        if (result == RESULT_OK) {
            if (data != null && (data.getData() != null || data.getClipData() != null)) out = WebChromeClient.FileChooserParams.parseResult(result, data);
            else if (camUri != null) out = new Uri[]{camUri};   // photo from the camera
        }
        fileCb.onReceiveValue(out); fileCb = null; camUri = null;
    }

    @Override
    public void onRequestPermissionsResult(int code, @NonNull String[] perms, @NonNull int[] res) {
        super.onRequestPermissionsResult(code, perms, res);
        if (code == REQ_NOTE) { QuickOpen.refresh(this); askBattery(); return; }
        if (code != REQ_BT) return;
        if (hasPerms()) {
            if (scanAfterPermission) doScan();
            if (gwScanAfterPermission) doGwScan();
            if (unlockAfterPermission != null) doUnlock(unlockAfterPermission);
            if (autoMac != null) autoScan();
        } else {
            emitError(unlockAfterPermission != null ? "unlock" : gwScanAfterPermission ? "gwscan" : "scan", "Bluetooth permission was not allowed. Allow 'Nearby devices' for this app in phone Settings.");
        }
        scanAfterPermission = false; gwScanAfterPermission = false; unlockAfterPermission = null;
    }


    // ---------- open the lock with Bluetooth (admin key, or a guest/staff personal key) ----------
    private void doUnlock(String lockData) {
        if (!TTLockClient.getDefault().isBLEEnabled(this)) {
            TTLockClient.getDefault().requestBleEnable(this);
            emitError("unlock", "Bluetooth is OFF. Turn it on, then tap OPEN again.");
            return;
        }
        TTLockClient.getDefault().controlLock(ControlAction.UNLOCK, lockData, new ControlLockCallback() {
            @Override
            public void onControlLockSuccess(ControlLockResult result) {
                try { JSONObject o = new JSONObject(); o.put("type", "unlock"); o.put("ok", true); emit(o); } catch (Exception ignored) {}
            }
            @Override
            public void onFail(LockError error) {
                emitError("unlock", error == null ? "Could not open. Stand closer to the door and try again." : error.getDescription());
            }
        });
    }

    // ---------- auto-unlock (guest app): open when the phone comes very close to this lock ----------
    private void autoScan() {
        if (autoMac == null || autoScanning || autoBusy || !hasPerms() || !TTLockClient.getDefault().isBLEEnabled(this)) return;
        autoScanning = true;
        TTLockClient.getDefault().startScanLock(new ScanLockCallback() {
            @Override
            public void onScanLockSuccess(ExtendedBluetoothDevice device) {
                if (autoMac == null || autoBusy || device == null || device.getAddress() == null || !autoMac.equalsIgnoreCase(device.getAddress())) return;
                int rssi = device.getRssi();
                if (!autoArmed) { if (rssi < autoRssi - 15) autoArmed = true; return; }   // must walk away before it opens again
                if (rssi < autoRssi) return;
                autoBusy = true; autoArmed = false; autoStop();
                final String data = autoData;
                TTLockClient.getDefault().controlLock(ControlAction.UNLOCK, data, new ControlLockCallback() {
                    @Override
                    public void onControlLockSuccess(ControlLockResult result) {
                        autoBusy = false;
                        try { JSONObject o = new JSONObject(); o.put("type", "auto_unlock"); o.put("ok", true); emit(o); } catch (Exception ignored) {}
                        ui.postDelayed(() -> autoScan(), 4000);
                    }
                    @Override
                    public void onFail(LockError error) {
                        autoBusy = false; autoArmed = true;
                        try { JSONObject o = new JSONObject(); o.put("type", "auto_unlock"); o.put("ok", false); o.put("error", error == null ? "Could not open" : error.getDescription()); emit(o); } catch (Exception ignored) {}
                        ui.postDelayed(() -> autoScan(), 6000);
                    }
                });
            }
            @Override
            public void onFail(LockError error) { autoScanning = false; ui.postDelayed(() -> autoScan(), 8000); }
        });
    }
    private void autoStop() {
        if (autoScanning) { try { TTLockClient.getDefault().stopScanLock(); } catch (Exception ignored) {} autoScanning = false; }
    }

    // ---------- StayLock Air (gateway) ----------
    private void doGwScan() {
        if (!GatewayClient.getDefault().isBLEEnabled(this)) {
            GatewayClient.getDefault().requestBleEnable(this);
            emitError("gwscan", "Bluetooth is OFF. Turn it on, then try again.");
            return;
        }
        gwFound.clear();
        // Android refuses a 2nd scan while one runs (error 1): stop the lock scan and any old gateway scan first
        try { TTLockClient.getDefault().stopScanLock(); } catch (Exception ignored) {}
        try { GatewayClient.getDefault().stopScanGateway(); } catch (Exception ignored) {}
        web.postDelayed(this::startGwScan, 600);
    }

    private void startGwScan() {
        GatewayClient.getDefault().startScanGateway(new ScanGatewayCallback() {
            @Override
            public void onScanGatewaySuccess(ExtendedBluetoothDevice device) {
                if (device == null || device.getAddress() == null) return;
                gwFound.put(device.getAddress(), device);
                try {
                    JSONObject o = new JSONObject();
                    o.put("type", "gwscan"); o.put("mac", device.getAddress());
                    o.put("name", device.getName() == null ? "" : device.getName());
                    o.put("rssi", device.getRssi()); o.put("settingMode", device.isSettingMode());
                    emit(o);
                } catch (Exception ignored) {}
            }
            @Override
            public void onScanFailed(int errorCode) {
                if (errorCode == 1) return; // a scan is already running: its results still arrive
                emitError("gwscan", "Bluetooth scan failed (" + errorCode + "). Turn Bluetooth off and on, then try again.");
            }
        });
    }

    private void gwWifi(final String mac) {
        GatewayClient.getDefault().scanWiFiByGateway(mac, new ScanWiFiByGatewayCallback() {
            @Override
            public void onScanWiFiByGateway(List<WiFi> wiFis) {
                try {
                    JSONArray a = new JSONArray();
                    if (wiFis != null) for (WiFi w : wiFis) if (w != null && w.ssid != null) a.put(w.ssid);
                    JSONObject o = new JSONObject(); o.put("type", "gwwifi"); o.put("ok", true); o.put("list", a); emit(o);
                } catch (Exception ignored) {}
            }
            @Override
            public void onScanWiFiByGatewaySuccess() {}
            @Override
            public void onFail(GatewayError error) { emitError("gwwifi", error == null ? "Wi-Fi scan failed" : error.getDescription()); }
        });
    }

    private void doScan() {
        if (!TTLockClient.getDefault().isBLEEnabled(this)) {
            TTLockClient.getDefault().requestBleEnable(this);
            emitError("scan", "Bluetooth is OFF. Turn it on, then try again.");
            return;
        }
        found.clear();
        try { GatewayClient.getDefault().stopScanGateway(); } catch (Exception ignored) {}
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
        public String appKind() { return BuildConfig.GUEST ? "guest" : "admin"; }

        /** Android share sheet: Bluetooth, WhatsApp, Messenger, email… */
        @JavascriptInterface
        public void shareText(String text) {
            if (!trustedPage || text == null) return;
            runOnUiThread(() -> {
                Intent i = new Intent(Intent.ACTION_SEND); i.setType("text/plain"); i.putExtra(Intent.EXTRA_TEXT, text); i.putExtra(Intent.EXTRA_SUBJECT, "Your door key");
                try { startActivity(Intent.createChooser(i, "Share key")); } catch (Exception ignored) { }
            });
        }

        /** open a link in its own app (Google Maps, Facebook, phone…) */
        @JavascriptInterface
        public void openUrl(String url) { runOnUiThread(() -> { if (!openOutside(url)) web.loadUrl(url); }); }

        // keys for offline use: kind = "guest" | "admin" | "staff"; json = [{door, lockData, to, model, pin}]
        @JavascriptInterface
        public void saveKeys(String kind, String json) {
            if (!trustedPage) return;   // a page that is not ours gets nothing
            keyStore().edit().putString("k_" + kind, json == null ? "[]" : json).apply();
            if ("guest".equals(kind)) runOnUiThread(() -> { askNotify(); QuickOpen.refresh(MainActivity.this); if (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(MainActivity.this, "android.permission.POST_NOTIFICATIONS") == PackageManager.PERMISSION_GRANTED) askBattery(); });
        }

        // Quick open (guest app): OPEN button in a notification, so the door opens without opening the app
        @JavascriptInterface
        public void quickOpen(boolean on) { runOnUiThread(() -> { if (on) askNotify(); QuickOpen.setEnabled(MainActivity.this, on); }); }

        // the guest's booking code + email, so the app can check in the background if the stay is still on
        @JavascriptInterface
        public void saveGuest(String code, String email) {
            if (!trustedPage) return;   // a page that is not ours gets nothing
            SharedPreferences.Editor e = keyStore().edit();
            if (code == null || code.isEmpty()) e.remove("g_code").remove("g_email"); else e.putString("g_code", code).putString("g_email", email == null ? "" : email);
            e.apply();
        }

        // home screen "Open door" button(s): returns how many the phone was asked to add (-1 = this home screen cannot)
        @JavascriptInterface
        public int addHomeButtons() { return QuickOpen.pinShortcuts(MainActivity.this); }

        @JavascriptInterface
        public String quickOpenState() { return QuickOpen.enabled(MainActivity.this) ? "1" : "0"; }

        @JavascriptInterface
        public String getKeys() {
            if (!trustedPage) return "{}";   // a page that is not ours gets nothing
            try {
                JSONObject o = new JSONObject();
                for (String k : new String[]{"guest", "admin", "staff"}) o.put(k, new JSONArray(keyStore().getString("k_" + k, "[]")));
                return o.toString();
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface
        public void clearKeys(String kind) { keyStore().edit().remove("k_" + kind).apply(); if ("guest".equals(kind)) runOnUiThread(() -> QuickOpen.refresh(MainActivity.this)); }

        // auto-unlock on/off for one door. rssi: how close (-62 = about 1 metre)
        @JavascriptInterface
        public void startAutoUnlock(final String mac, final String lockData, final int rssi) {
            if (!trustedPage) return;   // a page that is not ours gets nothing
            runOnUiThread(() -> {
                if (mac == null || mac.isEmpty() || lockData == null) return;
                boolean same = mac.equalsIgnoreCase(autoMac);
                autoMac = mac; autoData = lockData; autoRssi = rssi == 0 ? -62 : rssi; if (!same) autoArmed = true;
                if (!hasPerms()) { ActivityCompat.requestPermissions(MainActivity.this, neededPerms(), REQ_BT); return; }
                if (!TTLockClient.getDefault().isBLEEnabled(MainActivity.this)) { TTLockClient.getDefault().requestBleEnable(MainActivity.this); return; }
                autoScan();
            });
        }

        @JavascriptInterface
        public void stopAutoUnlock() { runOnUiThread(() -> { autoMac = null; autoData = null; autoStop(); }); }

        @JavascriptInterface
        public void goOnline() { runOnUiThread(() -> web.loadUrl(APP_URL + "&t=" + System.currentTimeMillis())); }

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
            if (!trustedPage) return;   // a page that is not ours gets nothing
            if (BuildConfig.GUEST) { emitError("init", "Not available in the guest app"); return; }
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
        public void startGatewayScan() {
            if (BuildConfig.GUEST) { emitError("gwscan", "Not available in the guest app"); return; }
            runOnUiThread(() -> {
                if (!hasPerms()) {
                    gwScanAfterPermission = true;
                    ActivityCompat.requestPermissions(MainActivity.this, neededPerms(), REQ_BT);
                } else doGwScan();
            });
        }

        @JavascriptInterface
        public void stopGatewayScan() {
            runOnUiThread(() -> { try { GatewayClient.getDefault().stopScanGateway(); } catch (Exception ignored) {} });
        }

        @JavascriptInterface
        public void connectGateway(final String mac) {
            if (BuildConfig.GUEST) { emitError("gwconn", "Not available in the guest app"); return; }
            runOnUiThread(() -> {
                ExtendedBluetoothDevice d = gwFound.get(mac);
                if (d == null) { emitError("gwconn", "StayLock Air not found. Replug its power and search again."); return; }
                try { GatewayClient.getDefault().stopScanGateway(); } catch (Exception ignored) {}
                GatewayClient.getDefault().connectGateway(d, new ConnectCallback() {
                    @Override
                    public void onConnectSuccess(ExtendedBluetoothDevice device) {
                        try { JSONObject o = new JSONObject(); o.put("type", "gwconn"); o.put("ok", true); o.put("mac", mac); emit(o); } catch (Exception ignored) {}
                        gwWifi(mac);
                    }
                    @Override
                    public void onDisconnected() {
                        if (!gwIniting) emitError("gwconn", "StayLock Air left setup mode. Replug its power and search again.");
                    }
                });
            });
        }

        @JavascriptInterface
        public void initGateway(final String mac, final String ssid, final String wifiPwd, final int uid, final String md5Pwd) {
            if (!trustedPage) return;
            if (BuildConfig.GUEST) { emitError("gwinit", "Not available in the guest app"); return; }
            runOnUiThread(() -> {
                ExtendedBluetoothDevice d = gwFound.get(mac);
                if (d == null) { emitError("gwinit", "StayLock Air not found. Search again."); return; }
                ConfigureGatewayInfo c = new ConfigureGatewayInfo();
                c.uid = uid; c.userPwd = md5Pwd; c.ssid = ssid; c.wifiPwd = wifiPwd;
                c.plugName = mac; c.plugVersion = d.getGatewayType();
                gwIniting = true;
                GatewayClient.getDefault().initGateway(c, new InitGatewayCallback() {
                    @Override
                    public void onInitGatewaySuccess(DeviceInfo info) {
                        gwIniting = false;
                        try {
                            JSONObject o = new JSONObject(); o.put("type", "gwinit"); o.put("ok", true); o.put("mac", mac);
                            o.put("modelNum", info == null ? "" : info.getModelNum());
                            o.put("hardwareRevision", info == null ? "" : info.hardwareRevision);
                            emit(o);
                        } catch (Exception ignored) {}
                    }
                    @Override
                    public void onFail(GatewayError error) {
                        gwIniting = false;
                        // diagnostics: which settings this SDK's gateway setup accepts (helps fix account/server problems)
                        StringBuilder f = new StringBuilder();
                        for (java.lang.reflect.Field x : ConfigureGatewayInfo.class.getFields()) f.append(x.getName()).append(' ');
                        emitError("gwinit", (error == null ? "Setup failed" : error.getDescription())
                            + " [account " + uid + ", fields: " + f.toString().trim() + "]");
                    }
                });
            });
        }

        @JavascriptInterface
        public void resetLock(final String lockData, final String mac) {
            if (!trustedPage) return;   // a page that is not ours gets nothing
            if (BuildConfig.GUEST) { emitError("reset", "Not available in the guest app"); return; }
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
            if (!trustedPage) return;   // a page that is not ours gets nothing
            runOnUiThread(() -> {
                if (!hasPerms()) { unlockAfterPermission = lockData; ActivityCompat.requestPermissions(MainActivity.this, neededPerms(), REQ_BT); }
                else doUnlock(lockData);
            });
        }
    }
}
