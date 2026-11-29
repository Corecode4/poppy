package app.poppy.ops;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;

import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

public final class NativeCallAlerts extends FirebaseMessagingService {
    private static final String CHANNEL = "poppy_worker_calls";
    private static final String MESSAGES = "poppy_guest_messages";

    static boolean configure(Context context) {
        return FirebaseApp.initializeApp(context) != null;
    }

    @Override
    public void onMessageReceived(RemoteMessage message) {
        if (!getSharedPreferences("poppy_worker", MODE_PRIVATE).getBoolean("callAlerts", false)) return;
        if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
        String type = message.getData().get("type");
        NotificationManager manager = getSystemService(NotificationManager.class);
        if ("message".equals(type)) {
            String issueId = message.getData().get("issueId");
            if (issueId != null && issueId.matches("[a-f0-9-]{36}")) showMessage(manager, issueId);
            return;
        }
        String callId = message.getData().get("callId");
        if (!"call".equals(type) || callId == null || !callId.matches("[a-f0-9-]{36}")) return;
        createCallChannel(manager);

        PendingIntent open = action(callId, "open", 0);
        PendingIntent answer = action(callId, "accept", 1);
        PendingIntent decline = action(callId, "decline", 2);
        Notification.Builder alert = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_poppy)
                .setContentTitle("Incoming Poppy call")
                .setContentText("A property task is waiting.")
                .setCategory(Notification.CATEGORY_CALL)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(open)
                .setAutoCancel(true)
                .setTimeoutAfter(110_000);

        if (Build.VERSION.SDK_INT >= 31 && (Build.VERSION.SDK_INT < 34 || manager.canUseFullScreenIntent())) {
            android.app.Person caller = new android.app.Person.Builder().setName("Poppy").setImportant(true).build();
            alert.setFullScreenIntent(open, true);
            alert.setStyle(Notification.CallStyle.forIncomingCall(caller, decline, answer));
        } else {
            alert.addAction(new Notification.Action.Builder(null, "Decline", decline).build());
            alert.addAction(new Notification.Action.Builder(null, "Answer", answer).build());
        }
        manager.notify(callId, 1, alert.build());
    }

    static void openSettings(android.app.Activity activity) {
        NotificationManager manager = activity.getSystemService(NotificationManager.class);
        createCallChannel(manager);
        boolean enabled = manager.areNotificationsEnabled();
        Intent settings = new Intent(enabled ? android.provider.Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS
                : android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS);
        settings.putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, activity.getPackageName());
        if (enabled) settings.putExtra(android.provider.Settings.EXTRA_CHANNEL_ID, CHANNEL);
        activity.startActivity(settings);
    }

    private static void createCallChannel(NotificationManager manager) {
        NotificationChannel channel = new NotificationChannel(CHANNEL, "Poppy incoming calls", NotificationManager.IMPORTANCE_HIGH);
        channel.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build());
        channel.enableVibration(true);
        manager.createNotificationChannel(channel);
    }

    private void showMessage(NotificationManager manager, String issueId) {
        manager.createNotificationChannel(new NotificationChannel(MESSAGES, "Guest messages", NotificationManager.IMPORTANCE_DEFAULT));
        Intent target = new Intent(this, WorkerHome.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent open = PendingIntent.getActivity(this, issueId.hashCode(), target, PendingIntent.FLAG_IMMUTABLE);
        Notification alert = new Notification.Builder(this, MESSAGES)
                .setSmallIcon(R.drawable.ic_poppy)
                .setContentTitle("New guest message")
                .setContentText("Open Poppy Worker to read the update.")
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build();
        manager.notify(issueId, 2, alert);
    }

    private PendingIntent action(String callId, String response, int offset) {
        Intent intent = new Intent(this, WorkerHome.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra("callId", callId).putExtra("callAction", response);
        return PendingIntent.getActivity(this, callId.hashCode() + offset, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
