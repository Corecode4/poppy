package app.poppy.ops;

import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsServiceConnection;
import androidx.browser.customtabs.CustomTabsSession;
import androidx.browser.trusted.TrustedWebActivityIntentBuilder;
import android.app.*;
import android.content.*;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.os.Bundle;
import android.provider.Settings;
import android.widget.*;
import java.io.*;
import java.net.*;
import java.security.MessageDigest;
import org.json.JSONObject;

public class Home extends Activity {
    private TextView status;
    private Button update;
    private long available;
    private String digest;

    public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(1);
        page.setPadding(40, 72, 40, 36);
        page.setBackgroundColor(0xfff8f4ff);
        setContentView(page);
        TextView title = new TextView(this);
        title.setText("Poppy"); title.setTextSize(42); title.setTextColor(0xff512078);
        page.addView(title);
        button(page, "Talk to Poppy", () -> open("/"));
        button(page, "Worker calls and tasks", () -> open("/poppy-staff.html"));
        button(page, "Management office", () -> open("/poppy.html"));
        status = new TextView(this); page.addView(status);
        update = button(page, "Install update", this::install);
        update.setVisibility(8);
        android.widget.Switch automatic = new android.widget.Switch(this);
        automatic.setText("Download new versions when Poppy opens");
        automatic.setChecked(getPreferences(0).getBoolean("autoUpdate", true));
        automatic.setOnCheckedChangeListener((view, checked) -> getPreferences(0).edit().putBoolean("autoUpdate", checked).apply());
        page.addView(automatic);
        new Thread(this::check).start();
    }
    private Button button(LinearLayout page, String label, Runnable task) {
        Button b = new Button(this); b.setText(label); page.addView(b);
        b.setOnClickListener(v -> task.run()); return b;
    }
    private void open(String path) {
        Uri target = Uri.parse(BuildConfig.ORIGIN + path);
        String browser = CustomTabsClient.getPackageName(this, null);
        if (browser != null) {
            CustomTabsServiceConnection connection = new CustomTabsServiceConnection() {
                public void onCustomTabsServiceConnected(ComponentName name, CustomTabsClient client) {
                    try {
                        client.warmup(0);
                        CustomTabsSession session = client.newSession(null);
                        if (session == null) openBrowser(target);
                        else new TrustedWebActivityIntentBuilder(target).build(session).launchTrustedWebActivity(Home.this);
                    } finally { unbindService(this); }
                }
                public void onServiceDisconnected(ComponentName name) {}
            };
            if (CustomTabsClient.bindCustomTabsService(this, browser, connection)) return;
        }
        openBrowser(target);
    }
    private void openBrowser(Uri target) {
        try { startActivity(new Intent(Intent.ACTION_VIEW, target)); }
        catch (ActivityNotFoundException unavailable) { status.setText("Install a browser that supports worker notifications."); }
    }
    private HttpURLConnection fetch(String path) throws Exception {
        HttpURLConnection c = (HttpURLConnection)new URL(BuildConfig.ORIGIN + path).openConnection();
        c.setConnectTimeout(10000); c.setReadTimeout(20000); c.setInstanceFollowRedirects(false);
        if (c.getResponseCode() != 200) { c.disconnect(); throw new IOException(); }
        return c;
    }
    private void check() {
        try {
            HttpURLConnection c = fetch("/android/latest.json");
            try (BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream()))) {
                StringBuilder body = new StringBuilder(); int ch;
                while ((ch=r.read())!=-1 && body.length()<4096) body.append((char)ch);
                JSONObject release = new JSONObject(body.toString());
                available = release.getLong("versionCode"); digest = release.getString("sha256");
                if (!digest.matches("[a-f0-9]{64}")) throw new IOException();
            } finally { c.disconnect(); }
            runOnUiThread(() -> { status.setText(available > BuildConfig.VERSION_CODE ? "An update is ready." : "Poppy is up to date."); update.setVisibility(available > BuildConfig.VERSION_CODE ? 0 : 8);
                if (available > BuildConfig.VERSION_CODE && getPreferences(0).getBoolean("autoUpdate", true) && getPackageManager().canRequestPackageInstalls() && !isFinishing()) install(); });
        } catch (Exception e) { runOnUiThread(() -> status.setText("Update check unavailable.")); }
    }
    private void install() {
        if (!getPackageManager().canRequestPackageInstalls()) {
            startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:"+getPackageName()))); return;
        }
        update.setEnabled(false);
        new Thread(() -> {
            PackageInstaller pi = getPackageManager().getPackageInstaller(); int id = -1;
            try {
                PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                params.setAppPackageName(getPackageName()); id = pi.createSession(params);
                try (PackageInstaller.Session session = pi.openSession(id)) {
                    MessageDigest hash = MessageDigest.getInstance("SHA-256");
                    HttpURLConnection c = fetch("/android/poppy.apk");
                    try (InputStream in = c.getInputStream(); OutputStream out = session.openWrite("base.apk",0,-1)) {
                        byte[] buf = new byte[16384]; long total = 0; int n;
                        while ((n=in.read(buf))!=-1) { total+=n; if(total>32*1024*1024) throw new IOException(); hash.update(buf,0,n); out.write(buf,0,n); }
                        session.fsync(out);
                    } finally { c.disconnect(); }
                    StringBuilder actual=new StringBuilder(); for(byte b:hash.digest()) actual.append(String.format("%02x",b));
                    if (!actual.toString().equals(digest)) throw new IOException();
                    int flags=PendingIntent.FLAG_UPDATE_CURRENT | (android.os.Build.VERSION.SDK_INT>=31 ? PendingIntent.FLAG_MUTABLE : 0);
                    session.commit(PendingIntent.getBroadcast(this,id,new Intent(this,Installation.class),flags).getIntentSender());
                }
            } catch(Exception e) { if(id>=0) pi.abandonSession(id); runOnUiThread(() -> status.setText("Update failed. Try again.")); }
            finally { runOnUiThread(() -> update.setEnabled(true)); }
        }).start();
    }
}
