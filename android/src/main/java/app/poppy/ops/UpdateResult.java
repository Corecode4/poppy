package app.poppy.ops;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.widget.Toast;

public final class UpdateResult extends BroadcastReceiver {
    @Override public void onReceive(Context c, Intent result) {
        SharedPreferences pref = AndroidUpdates.prefs(c);
        int id = result.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
        if (id < 0 || id != pref.getInt("session", -1)) return;
        int status = result.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = result.getParcelableExtra(Intent.EXTRA_INTENT);
            Activity activity = AndroidUpdates.visible;
            if (!result.getBooleanExtra("background", true) && activity != null && confirm != null) {
                activity.startActivity(confirm);
                return;
            }
            try { c.getPackageManager().getPackageInstaller().abandonSession(id); } catch (RuntimeException ignored) { }
            pref.edit().putInt("manual", result.getIntExtra("version", 0)).apply();
        } else if (status != PackageInstaller.STATUS_SUCCESS && AndroidUpdates.visible != null) {
            Toast.makeText(c, "Update postponed. Reopen Poppy to try again.", Toast.LENGTH_LONG).show();
        }
        pref.edit().remove("session").apply();
    }
}
