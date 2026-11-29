package app.poppy.ops;
import android.content.*;
import android.content.pm.PackageInstaller;
import android.widget.Toast;
public class Installation extends BroadcastReceiver {
    public void onReceive(Context context, Intent result) {
        int status=result.getIntExtra(PackageInstaller.EXTRA_STATUS,PackageInstaller.STATUS_FAILURE);
        if(status==PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent prompt=result.getParcelableExtra(Intent.EXTRA_INTENT);
            if(prompt!=null) context.startActivity(prompt.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } else if(status!=PackageInstaller.STATUS_SUCCESS) Toast.makeText(context,"Poppy update was not installed.",Toast.LENGTH_LONG).show();
    }
}
