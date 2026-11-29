package app.poppy.ops;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;
import android.widget.Toast;

import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class AndroidUpdates {
    static final ExecutorService io = Executors.newSingleThreadExecutor();
    private static final Handler main = new Handler(Looper.getMainLooper());
    static volatile Activity visible;
    private static final int JOB = 67101;
    private final Activity activity;
    private int offered;
    private long lastCheck;
    private final Runnable poll = this::start;

    AndroidUpdates(Activity activity) { this.activity = activity; }
    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("app_updates", Context.MODE_PRIVATE); }
    private static File apk(Context c) { return new File(c.getFilesDir(), "poppy-update.apk"); }

    void start() {
        visible = activity;
        JobScheduler scheduler = activity.getSystemService(JobScheduler.class);
        if (scheduler.getPendingJob(JOB) == null) {
            scheduler.schedule(new JobInfo.Builder(JOB, new ComponentName(activity, UpdateJob.class))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true)
                    .setPeriodic(60 * 60_000L).build());
        }
        main.removeCallbacks(poll);
        main.postDelayed(poll, 15 * 60_000L);
        long now = android.os.SystemClock.elapsedRealtime();
        boolean refresh = lastCheck == 0 || now - lastCheck >= 15 * 60_000L;
        if (refresh) lastCheck = now;
        Context app = activity.getApplicationContext();
        io.execute(() -> {
            if (refresh) check(app);
            int version = prefs(app).getInt("ready", 0);
            if (version > BuildConfig.VERSION_CODE && apk(app).isFile()) main.post(() -> offer(version));
        });
    }
    void pause() {
        if (visible == activity) visible = null;
        main.removeCallbacks(poll);
    }

    private void offer(int version) {
        if (visible != activity || activity.isFinishing() || activity.isDestroyed() || offered == version) return;
        if (activity instanceof WorkerHome && ((WorkerHome)activity).hasActiveCall()) return;
        offered = version;
        boolean allowed = activity.getPackageManager().canRequestPackageInstalls();
        new AlertDialog.Builder(activity).setTitle("Poppy update ready")
                .setMessage(allowed ? "Version 1.0." + version + " has downloaded. Install it now?"
                        : "Version 1.0." + version + " has downloaded. Allow updates from Poppy in Android settings to install it.")
                .setPositiveButton(allowed ? "Install update" : "Allow updates", (dialog, which) -> {
                    if (!allowed) {
                        offered = 0;
                        activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + activity.getPackageName())));
                    } else io.execute(() -> install(activity.getApplicationContext(), version, false));
                }).setNegativeButton("Later", (dialog, which) -> main.postDelayed(() -> offered = 0, 15 * 60_000L)).show();
    }

    private static HttpURLConnection open(String path) throws IOException {
        HttpURLConnection connection = (HttpURLConnection)new URL(BuildConfig.ORIGIN + path).openConnection();
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(7000);
        connection.setReadTimeout(15000);
        if (connection.getResponseCode() == 200) return connection;
        connection.disconnect();
        throw new IOException("Update server unavailable");
    }

    static boolean check(Context c) {
        File target = apk(c), part = new File(c.getFilesDir(), "poppy-update.part");
        try {
            SharedPreferences pref = prefs(c);
            if (pref.getInt("ready", 0) <= BuildConfig.VERSION_CODE && target.exists()) target.delete();
            String audience = BuildConfig.WORKER_APP ? "worker" : "guest";
            HttpURLConnection manifest = open("/android/" + audience + "/update.json");
            JSONObject release;
            try (InputStream in = manifest.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] chunk = new byte[1024]; int n;
                while ((n = in.read(chunk)) != -1) {
                    if (out.size() + n > 4096) throw new IOException("Invalid release metadata");
                    out.write(chunk, 0, n);
                }
                release = new JSONObject(out.toString("UTF-8"));
            } finally { manifest.disconnect(); }
            int version = release.getInt("versionCode");
            if (version <= BuildConfig.VERSION_CODE) return true;
            String hash = release.getString("sha256");
            if (!hash.matches("[0-9a-f]{64}")) throw new IOException("Invalid update hash");
            if (pref.getInt("ready", 0) == version && hash.equals(pref.getString("hash", "")) && target.isFile()) return true;
            HttpURLConnection download = open("/android/releases/poppy-" + (BuildConfig.WORKER_APP ? "" : "guest-") + "1.0." + version + ".apk");
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (InputStream in = download.getInputStream(); FileOutputStream out = new FileOutputStream(part)) {
                byte[] chunk = new byte[65536]; int n, total = 0;
                while ((n = in.read(chunk)) != -1) {
                    total += n;
                    if (total > 64 * 1024 * 1024) throw new IOException("APK too large");
                    digest.update(chunk, 0, n); out.write(chunk, 0, n);
                }
                out.getFD().sync();
            } finally { download.disconnect(); }
            StringBuilder hex = new StringBuilder();
            for (byte b : digest.digest()) hex.append(String.format(java.util.Locale.ROOT, "%02x", b & 255));
            if (!hash.contentEquals(hex)) throw new IOException("Update hash mismatch");
            PackageManager pm = c.getPackageManager();
            PackageInfo info = pm.getPackageArchiveInfo(part.getPath(), PackageManager.GET_SIGNATURES);
            PackageInfo own = pm.getPackageInfo(c.getPackageName(), PackageManager.GET_SIGNATURES);
            if (info == null || !own.packageName.equals(info.packageName) || info.versionCode != version ||
                    info.signatures == null || !Arrays.equals(info.signatures, own.signatures)) throw new IOException("Invalid signed update");
            android.system.Os.rename(part.getPath(), target.getPath());
            pref.edit().putInt("ready", version).putString("hash", hash).commit();
            return true;
        } catch (Exception e) {
            Log.w("PoppyUpdates", "Update check will retry", e); return false;
        } finally { if (part.exists()) part.delete(); }
    }

    static void install(Context c, int version, boolean background) {
        if (version <= BuildConfig.VERSION_CODE || prefs(c).getInt("ready", 0) != version ||
                !c.getPackageManager().canRequestPackageInstalls()) return;
        SharedPreferences pref = prefs(c);
        if (background && (visible != null || Build.VERSION.SDK_INT < 31 || pref.getInt("manual", 0) == version)) return;
        PackageInstaller installer = c.getPackageManager().getPackageInstaller();
        int id = -1;
        try {
            int prior = pref.getInt("session", -1);
            if (prior >= 0 && installer.getSessionInfo(prior) != null) {
                if (System.currentTimeMillis() - pref.getLong("started", 0) < 15 * 60_000L) return;
                installer.abandonSession(prior);
            }
            File file = apk(c);
            PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            params.setAppPackageName(c.getPackageName()); params.setSize(file.length());
            if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(background ?
                    PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED : PackageInstaller.SessionParams.USER_ACTION_REQUIRED);
            id = installer.createSession(params);
            try (PackageInstaller.Session session = installer.openSession(id)) {
                try (InputStream in = new FileInputStream(file); OutputStream out = session.openWrite("base.apk", 0, file.length())) {
                    byte[] chunk = new byte[65536]; int n;
                    while ((n = in.read(chunk)) != -1) out.write(chunk, 0, n);
                    session.fsync(out);
                }
                if (background && visible != null) { installer.abandonSession(id); return; }
                pref.edit().putInt("session", id).putLong("started", System.currentTimeMillis()).commit();
                Intent result = new Intent(c, UpdateResult.class).putExtra("background", background).putExtra("version", version);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
                session.commit(PendingIntent.getBroadcast(c, id, result, flags).getIntentSender());
            }
        } catch (Exception e) {
            if (id >= 0) try { installer.abandonSession(id); } catch (RuntimeException ignored) { }
            pref.edit().remove("session").apply();
            Log.w("PoppyUpdates", "Installer unavailable", e);
            if (!background) main.post(() -> Toast.makeText(c, "Could not start the update. Reopen Poppy to retry.", Toast.LENGTH_LONG).show());
        }
    }
}
