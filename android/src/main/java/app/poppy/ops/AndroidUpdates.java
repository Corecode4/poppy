package app.poppy.ops;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.SystemClock;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

import org.json.JSONObject;

final class AndroidUpdates {
    private final Activity activity;
    private boolean foreground;
    private boolean checking;
    private long lastCheck;
    private int offeredVersion;

    AndroidUpdates(Activity activity) {
        this.activity = activity;
    }

    void start() {
        foreground = true;
        long now = SystemClock.elapsedRealtime();
        if (checking || (lastCheck > 0 && now - lastCheck < 15 * 60_000)) return;
        lastCheck = now;
        checking = true;
        new Thread(this::checkForUpdate, "Poppy update check").start();
    }

    void pause() {
        foreground = false;
    }

    private void checkForUpdate() {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(BuildConfig.ORIGIN + "/android/" + (BuildConfig.WORKER_APP ? "worker/" : "guest/") + "update.json").openConnection();
            connection.setConnectTimeout(4500);
            connection.setReadTimeout(6500);
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            if (connection.getResponseCode() != 200) return;
            JSONObject release;
            try (InputStream in = connection.getInputStream();
                 ByteArrayOutputStream buffer = new ByteArrayOutputStream()) {
                byte[] bytes = new byte[1024];
                for (int length; (length = in.read(bytes)) != -1;) {
                    if (buffer.size() + length > 4096) return;
                    buffer.write(bytes, 0, length);
                }
                release = new JSONObject(new String(buffer.toByteArray(), StandardCharsets.UTF_8));
            }
            int version = release.getInt("versionCode");
            if (version <= BuildConfig.VERSION_CODE ||
                    !release.getString("sha256").matches("[a-f0-9]{64}")) return;
            activity.runOnUiThread(() -> offerUpdate(version));
        } catch (Exception unavailable) {
            // App features are available while the update server is unreachable.
        } finally {
            if (connection != null) connection.disconnect();
            activity.runOnUiThread(() -> checking = false);
        }
    }

    private void offerUpdate(int version) {
        if (activity.isFinishing() || activity.isDestroyed() || !foreground || offeredVersion >= version) return;
        offeredVersion = version;
        Uri packageUrl = Uri.parse(BuildConfig.ORIGIN + "/android/releases/" + (BuildConfig.WORKER_APP ? "poppy-1.0." : "poppy-guest-1.0.") + version + ".apk");
        new AlertDialog.Builder(activity)
                .setTitle("Poppy update available")
                .setMessage("Poppy 1.0." + version + " is ready. Download it, then confirm the update in Android.")
                .setPositiveButton("Get update", (dialog, which) -> activity.startActivity(new Intent(Intent.ACTION_VIEW, packageUrl)))
                .setNegativeButton("Later", null)
                .show();
    }

}
