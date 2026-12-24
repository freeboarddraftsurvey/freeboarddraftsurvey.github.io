package com.staylock.admin;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Door opened from the notification, home screen button or pop-up (no app screen): write it in the hostel's door log
 * (who opened + when). With no internet it is kept on the phone and sent later.
 */
final class DoorLog {
    private static final String FN = "https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/staylock-sync";
    private static final String SB_KEY = "sb_publishable_66Ftw7Bsu58mQR0I0npN1g_lPArAoKF";   // public key (same as the web pages)

    static void add(Context c, String door, boolean ok, String err) {
        try {
            SharedPreferences p = c.getSharedPreferences("staylock_keys", Context.MODE_PRIVATE);
            String code = p.getString("g_code", ""), email = p.getString("g_email", "");
            if (code.isEmpty()) return;
            JSONArray q = new JSONArray(p.getString("logq", "[]"));
            JSONObject x = new JSONObject();
            x.put("code", code); x.put("email", email); x.put("door", door == null ? "" : door); x.put("ok", ok); x.put("error", err == null ? "" : err); x.put("at", System.currentTimeMillis());
            q.put(x);
            while (q.length() > 30) q.remove(0);
            p.edit().putString("logq", q.toString()).apply();
        } catch (Exception ignored) { }
        flush(c);
    }

    /** send the waiting log lines (in the background) */
    static void flush(Context c) {
        final Context app = c.getApplicationContext();
        new Thread(() -> {
            SharedPreferences p = app.getSharedPreferences("staylock_keys", Context.MODE_PRIVATE);
            synchronized (DoorLog.class) {
                try {
                    JSONArray q = new JSONArray(p.getString("logq", "[]"));
                    while (q.length() > 0) {
                        JSONObject x = q.getJSONObject(0);
                        x.put("action", "guest_bt_log");
                        HttpURLConnection h = (HttpURLConnection) new URL(FN).openConnection();
                        h.setConnectTimeout(8000); h.setReadTimeout(10000); h.setRequestMethod("POST"); h.setDoOutput(true);
                        h.setRequestProperty("apikey", SB_KEY); h.setRequestProperty("Authorization", "Bearer " + SB_KEY); h.setRequestProperty("Content-Type", "application/json");
                        OutputStream os = h.getOutputStream(); os.write(x.toString().getBytes(StandardCharsets.UTF_8)); os.close();
                        int rc = h.getResponseCode(); h.disconnect();
                        if (rc >= 500) break;   // try again later
                        q.remove(0);
                        p.edit().putString("logq", q.toString()).apply();
                    }
                } catch (Exception ignored) { }   // no internet: kept for later
            }
        }).start();
    }
}
