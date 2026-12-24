package com.staylock.admin;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Keeps the Quick open notification there without opening the app:
 * after a phone restart, after an app update, if the notification is swiped away, and every 30 minutes.
 * With internet it also asks Staylo if the stay is still on; cancelled or checked out = the key is removed from the phone.
 */
public class QuickOpenReceiver extends BroadcastReceiver {
    static final String REFRESH = "com.staylock.QUICK_OPEN_REFRESH";
    private static final String SB_URL = "https://lerjwmbhxqnmzfqndqwq.supabase.co/rest/v1/rpc/guest_stay";
    private static final String SB_KEY = "sb_publishable_66Ftw7Bsu58mQR0I0npN1g_lPArAoKF";   // public key (same as the web pages)

    @Override
    public void onReceive(Context context, Intent intent) {
        if (!BuildConfig.GUEST) return;
        final Context c = context.getApplicationContext();
        final PendingResult pr = goAsync();
        new Thread(() -> {
            try { checkStay(c); } catch (Exception ignored) {}
            try { DoorLog.flush(c); } catch (Exception ignored) {}
            try { QuickOpen.refresh(c); } catch (Exception ignored) {}
            pr.finish();
        }).start();
    }

    /** ask Staylo if the booking is still on (only with internet); if it ended, forget the key */
    static void checkStay(Context c) {
        SharedPreferences p = c.getSharedPreferences("staylock_keys", Context.MODE_PRIVATE);
        String code = p.getString("g_code", ""), email = p.getString("g_email", "");
        if (code.isEmpty() || email.isEmpty()) return;
        try {
            HttpURLConnection h = (HttpURLConnection) new URL(SB_URL).openConnection();
            h.setConnectTimeout(8000); h.setReadTimeout(10000); h.setRequestMethod("POST"); h.setDoOutput(true);
            h.setRequestProperty("apikey", SB_KEY); h.setRequestProperty("Content-Type", "application/json");
            JSONObject body = new JSONObject(); body.put("p_code", code); body.put("p_email", email);
            OutputStream os = h.getOutputStream(); os.write(body.toString().getBytes(StandardCharsets.UTF_8)); os.close();
            if (h.getResponseCode() != 200) return;   // no internet / error: keep everything as it is
            InputStream in = h.getInputStream(); ByteArrayOutputStream b = new ByteArrayOutputStream(); byte[] buf = new byte[8192]; int n;
            while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
            in.close();
            String txt = b.toString("UTF-8").trim();
            boolean ended;
            if (txt.equals("null") || txt.isEmpty()) ended = true;
            else {
                JSONObject s = new JSONObject(txt);
                String st = s.optString("status", "");
                ended = st.isEmpty() || st.equals("null") || st.equals("checked_out") || st.equals("cancelled") || st.equals("no_show");
            }
            if (ended) p.edit().remove("k_guest").remove("g_code").remove("g_email").apply();
        } catch (Exception ignored) {}
    }
}
