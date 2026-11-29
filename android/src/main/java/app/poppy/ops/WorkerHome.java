package app.poppy.ops;

import android.Manifest;
import android.app.Activity;
import android.app.DatePickerDialog;
import android.app.TimePickerDialog;
import android.app.NotificationManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.credentials.CreateCredentialResponse;
import androidx.credentials.CreatePublicKeyCredentialRequest;
import androidx.credentials.CreatePublicKeyCredentialResponse;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.GetPublicKeyCredentialOption;
import androidx.credentials.PublicKeyCredential;
import androidx.credentials.exceptions.CreateCredentialException;
import androidx.credentials.exceptions.GetCredentialException;

import com.google.firebase.messaging.FirebaseMessaging;

import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.io.IOException;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.util.Calendar;
import java.time.Instant;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

public final class WorkerHome extends Activity {
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final CancellationSignal passkeyFlow = new CancellationSignal();
    private LinearLayout body;
    private LinearLayout login;
    private LinearLayout workspace;
    private EditText username;
    private EditText setupCode;
    private TextView notice;
    private TextView heading;
    private TextView assignment;
    private LinearLayout taskList;
    private LinearLayout callControls;
    private Button signIn;
    private Button enroll;
    private Button allowAlerts;
    private String pendingCall;
    private String pendingAction;
    private String activeCall;
    private EditText replyBox;
    private String visitTime;
    private volatile String session = "";
    private boolean foreground;
    private boolean legacyPresence;
    private boolean loadingCall;
    private boolean loadingTasks;
    private boolean signingIn;
    private boolean voicePlaying;
    private boolean gettingToken;
    private NativeWorkerAudio audio;
    private final AndroidUpdates updates = new AndroidUpdates(this);

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        session = getSharedPreferences("poppy_worker", MODE_PRIVATE).getString("session", "");
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setBackgroundColor(0xfffaf5ff);
        scroll.addView(body);
        scroll.setOnApplyWindowInsetsListener((view, insets) -> pad(body, insets));
        setContentView(scroll);
        audio = new NativeWorkerAudio(this);

        TextView brand = label(body, "poppy.", 42);
        brand.setTextColor(0xff4e2384);
        heading = label(body, "Worker sign-in", 25);
        notice = label(body, "Use the username assigned by your office.", 15);
        notice.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        login = column(body);
        username = new EditText(this);
        username.setHint("Your Poppy username");
        username.setSingleLine(true);
        username.setText(getSharedPreferences("poppy_worker", MODE_PRIVATE).getString("username", ""));
        login.addView(username);
        signIn = button(login, "Sign in with passkey", () -> beginPasskey(false));
        setupCode = new EditText(this);
        setupCode.setHint("One-time setup code");
        setupCode.setSingleLine(true);
        setupCode.setVisibility(View.GONE);
        login.addView(setupCode);
        enroll = button(login, "Set up my passkey", () -> {
            if (setupCode.getVisibility() != View.VISIBLE) {
                setupCode.setVisibility(View.VISIBLE);
                setupCode.requestFocus();
                enroll.setText("Create passkey");
            } else beginPasskey(true);
        });
        workspace = column(body);
        workspace.setVisibility(View.GONE);
        allowAlerts = button(workspace, "Enable native calls", this::enableAlerts);
        assignment = label(workspace, "", 18);
        callControls = column(workspace);
        taskList = column(workspace);
        button(workspace, "Sign out", this::signOutFromWorkspace);

        if (!session.isEmpty()) enterWorkspace();
        receiveIntent(getIntent());
    }

    @SuppressWarnings("deprecation")
    private WindowInsets pad(LinearLayout target, WindowInsets insets) {
        int padding = Math.round(22 * getResources().getDisplayMetrics().density);
        target.setPadding(padding + insets.getSystemWindowInsetLeft(), padding + insets.getSystemWindowInsetTop(),
                padding + insets.getSystemWindowInsetRight(), padding + insets.getSystemWindowInsetBottom());
        return insets;
    }

    private LinearLayout column(LinearLayout parent) {
        LinearLayout section = new LinearLayout(this);
        section.setOrientation(LinearLayout.VERTICAL);
        parent.addView(section);
        return section;
    }

    private TextView label(LinearLayout parent, String title, int size) {
        TextView text = new TextView(this);
        text.setText(title);
        text.setTextSize(size);
        text.setTextColor(0xff27183e);
        int margin = Math.round(7 * getResources().getDisplayMetrics().density);
        text.setPadding(0, margin, 0, margin);
        parent.addView(text);
        return text;
    }

    private Button button(LinearLayout parent, String title, Runnable task) {
        Button action = new Button(this);
        action.setText(title);
        action.setAllCaps(false);
        action.setOnClickListener(view -> task.run());
        parent.addView(action);
        return action;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        receiveIntent(intent);
    }

    private void receiveIntent(Intent intent) {
        String id = intent.getStringExtra("callId");
        if (id == null || !id.matches("[a-f0-9-]{36}")) return;
        pendingCall = id;
        pendingAction = intent.getStringExtra("callAction");
        getSystemService(NotificationManager.class).cancel(id, 1);
        if (session.isEmpty()) notice.setText("Sign in with your passkey to answer the Poppy call.");
        else refreshIncoming();
    }

    private void beginPasskey(boolean setup) {
        if (signingIn) return;
        if (Build.VERSION.SDK_INT < 28) {
            notice.setText("Worker passkeys require Android 9 or newer.");
            return;
        }
        String handle = username.getText().toString().trim().replaceFirst("^@", "");
        String code = setup ? setupCode.getText().toString().trim() : "";
        if (!handle.matches("[A-Za-z0-9_]{3,24}") || (setup && !code.matches("[A-Za-z0-9_-]{32}"))) {
            notice.setText(setup ? "Enter the assigned username and setup code." : "Enter the assigned username.");
            return;
        }
        signingIn = true;
        notice.setText("Opening your Android passkey…");
        task(() -> {
            JSONObject result = request("/api/native-workers/options", object("handle", handle, "setupCode", code));
            runOnUiThread(() -> showPasskey(handle, code, result));
        });
    }

    private void showPasskey(String handle, String code, JSONObject result) {
        if (isFinishing() || isDestroyed()) return;
        String options = result.optJSONObject("options").toString();
        String ticket = result.optString("ticket");
        CredentialManager manager = CredentialManager.create(this);
        if (!code.isEmpty()) {
            manager.createCredentialAsync(this, new CreatePublicKeyCredentialRequest(options),
                    passkeyFlow, getMainExecutor(), new CredentialManagerCallback<CreateCredentialResponse, CreateCredentialException>() {
                @Override public void onResult(CreateCredentialResponse response) {
                    if (response instanceof CreatePublicKeyCredentialResponse) verify(handle, code, ticket,
                            ((CreatePublicKeyCredentialResponse) response).getRegistrationResponseJson());
                    else authFailed();
                }
                @Override public void onError(CreateCredentialException error) { authFailed(); }
            });
        } else {
            GetCredentialRequest request = new GetCredentialRequest.Builder()
                    .addCredentialOption(new GetPublicKeyCredentialOption(options)).build();
            manager.getCredentialAsync(this, request, passkeyFlow, getMainExecutor(),
                    new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                @Override public void onResult(GetCredentialResponse result) {
                    if (result.getCredential() instanceof PublicKeyCredential) verify(handle, code, ticket,
                            ((PublicKeyCredential) result.getCredential()).getAuthenticationResponseJson());
                    else authFailed();
                }
                @Override public void onError(GetCredentialException error) { authFailed(); }
            });
        }
    }

    private void authFailed() {
        signingIn = false;
        notice.setText("Android could not use a passkey. Check your screen lock and password manager, then try again.");
    }

    private void verify(String handle, String code, String ticket, String credential) {
        task(() -> {
            request("/api/native-workers/verify", object("handle", handle, "setupCode", code,
                    "ticket", ticket, "credential", new JSONObject(credential)));
            runOnUiThread(() -> {
                signingIn = false;
                setupCode.setText("");
                getSharedPreferences("poppy_worker", MODE_PRIVATE).edit().putString("username", handle).apply();
                enterWorkspace();
            });
        });
    }

    private void enterWorkspace() {
        heading.setText("Worker calls");
        login.setVisibility(View.GONE);
        workspace.setVisibility(View.VISIBLE);
        notice.setText("Signed in as @" + username.getText().toString());
        refreshIncoming();
        refreshTasks();
        if (getSharedPreferences("poppy_worker", MODE_PRIVATE).getBoolean("callAlerts", false)) registerDevice();
    }

    private void enableAlerts() {
        if (!NativeCallAlerts.configure(this)) {
            notice.setText("Native calling setup is pending for this build.");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 4);
        } else registerDevice();
    }

    private void registerDevice() {
        if (gettingToken || session.isEmpty() || !NativeCallAlerts.configure(this)) return;
        if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
        gettingToken = true;
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener(result -> {
            gettingToken = false;
            if (!result.isSuccessful()) {
                notice.setText("Could not connect this device for calls. Try again.");
                return;
            }
            task(() -> {
                JSONObject status = request("/api/native-workers/device", object("token", result.getResult()));
                runOnUiThread(() -> {
                    if (!status.optBoolean("registered")) {
                        notice.setText("Poppy’s native calling service still needs to be enabled.");
                        return;
                    }
                    getSharedPreferences("poppy_worker", MODE_PRIVATE).edit().putBoolean("callAlerts", true).apply();
                    allowAlerts.setText("Native calls enabled");
                    notice.setText("This phone can receive calls for your Poppy username.");
                });
            });
        });
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (results.length == 0 || results[0] != PackageManager.PERMISSION_GRANTED) return;
        if (code == 4) registerDevice();
        if (code == 5) recordReply();
    }

    private void refreshTasks() {
        if (session.isEmpty() || loadingTasks) return;
        loadingTasks = true;
        final String currentSession = session;
        task(() -> {
            try {
                JSONObject snapshot = request("/api/poppy/snapshot?scope=worker", null);
                JSONArray issues = snapshot.optJSONArray("issues");
                JSONArray updates = snapshot.optJSONArray("updates");
                runOnUiThread(() -> {
                    if (!currentSession.equals(session) || isDestroyed()) return;
                    taskList.removeAllViews();
                    label(taskList, "Assigned tasks", 20);
                    for (int i = 0; issues != null && i < Math.min(issues.length(), 20); i++) {
                        JSONObject issue = issues.optJSONObject(i);
                        label(taskList, issue.optString("propertyCode") + " · " + issue.optString("problem"), 16);
                        for (int index = 0; updates != null && index < updates.length(); index++) {
                            JSONObject update = updates.optJSONObject(index);
                            if ("guest_message".equals(update.optString("kind")) &&
                                    issue.optString("id").equals(update.optString("issueId"))) {
                                label(taskList, update.optString("body"), 15);
                            }
                        }
                    }
                    if (issues == null || issues.length() == 0) label(taskList, "No assigned tasks yet.", 15);
                });
            } finally {
                runOnUiThread(() -> loadingTasks = false);
            }
        });
    }

    private void refreshIncoming() {
        if (loadingCall || session.isEmpty()) return;
        loadingCall = true;
        final String currentSession = session;
        io.execute(() -> {
            try {
                if (legacyPresence) request("/api/events", null, currentSession);
                JSONObject result = request("/api/calls/incoming?presence=1", null, currentSession);
                if (!legacyPresence && !result.optBoolean("presence")) {
                    legacyPresence = true;
                    request("/api/events", null, currentSession);
                }
                JSONArray calls = result.optJSONArray("calls");
                runOnUiThread(() -> {
                    if (foreground && !isDestroyed() && currentSession.equals(session)) displayIncoming(calls);
                });
            } catch (Exception error) { report(error); }
            finally { runOnUiThread(() -> loadingCall = false); }
        });
    }

    private void displayIncoming(JSONArray calls) {
        JSONObject selected = null;
        for (int i = 0; calls != null && i < calls.length(); i++) {
            JSONObject candidate = calls.optJSONObject(i);
            if (selected == null || candidate.optString("id").equals(pendingCall)) selected = candidate;
        }
        if (selected == null) {
            if (activeCall != null) clearCall("No active calls.");
            if (pendingCall != null) {
                notice.setText("That call has ended. Poppy will follow up if the task is still open.");
                pendingCall = null; pendingAction = null;
            }
            return;
        }
        final String id = selected.optString("id");
        getSystemService(NotificationManager.class).cancel(id, 1);
        if (id.equals(pendingCall) && !selected.optString("status").equals("accepted") &&
                ("accept".equals(pendingAction) || "decline".equals(pendingAction))) {
            String type = pendingAction;
            pendingCall = null; pendingAction = null;
            signal(id, type, null);
            return;
        }
        if ("ringing".equals(selected.optString("status"))) {
            if (id.equals(activeCall)) return;
            activeCall = id;
            callControls.removeAllViews();
            assignment.setText("Incoming Poppy call");
            button(callControls, "Answer", () -> signal(id, "accept", null));
            button(callControls, "Decline", () -> signal(id, "decline", null));
        } else {
            if (id.equals(activeCall) && voicePlaying) return;
            activeCall = id;
            voicePlaying = true;
            getSystemService(NotificationManager.class).cancel(id,1);
            callControls.removeAllViews();
            String instructions = selected.isNull("question") ? selected.optString("instructions") : selected.optString("question");
            assignment.setText(instructions);
            replyBox = new EditText(this);
            replyBox.setHint("Type your update");
            callControls.addView(replyBox);
            visitTime = null;
            Button visit = button(callControls, "Set visit time", () -> {});
            visit.setOnClickListener(view -> pickVisitTime(visit));
            button(callControls, "Speak reply", this::recordReply);
            button(callControls, "Send update", () -> signal(id, "ai-reply", replyBox.getText().toString()));
            button(callControls, "End call", () -> signal(id, "end", null));
            audio.speak(instructions);
        }
    }

    private void signal(String id, String type, String reply) {
        if ("ai-reply".equals(type) && (reply == null || reply.trim().isEmpty())) {
            notice.setText("Say or type a reply before sending.");
            return;
        }
        final String appointment = visitTime;
        task(() -> {
            JSONObject message = object("callId",id,"type",type);
            if (reply != null) message.put("reply",reply);
            if ("ai-reply".equals(type)) {
                message.put("dialogue", true);
                if (appointment != null) message.put("appointmentAt", appointment);
            }
            JSONObject result = request("/api/signal", message);
            runOnUiThread(() -> {
                String question = result.optString("question");
                if (!question.isEmpty() && id.equals(activeCall)) {
                    assignment.setText(question);
                    replyBox.setText("");
                    visitTime = null;
                    audio.speak(question);
                } else if ("accept".equals(type)) {
                    activeCall = null;
                    pendingCall = null; pendingAction = null;
                    refreshIncoming();
                } else {
                    clearCall("ai-reply".equals(type) ? "Worker update saved." : "Call ended.");
                    refreshTasks();
                }
            });
        });
    }

    private void recordReply() {
        if (activeCall == null) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 5);
            return;
        }
        if (audio.isRecording()) { audio.finishRecording(); return; }
        String id = activeCall;
        notice.setText("Listening. Pause at the end of your reply.");
        audio.listen(text -> {
            if (!id.equals(activeCall)) return;
            if (text.isEmpty()) notice.setText("I did not catch a reply. Speak again or type it.");
            else {
                replyBox.setText(text);
                notice.setText("Review your reply, then send the update.");
            }
        }, notice::setText);
    }

    private void pickVisitTime(Button button) {
        Calendar when = Calendar.getInstance();
        DatePickerDialog date = new DatePickerDialog(this, (picker, year, month, day) ->
            new TimePickerDialog(this, (time, hour, minute) -> {
                when.set(year, month, day, hour, minute, 0);
                when.set(Calendar.MILLISECOND, 0);
                if (when.getTimeInMillis() <= System.currentTimeMillis()) {
                    notice.setText("Choose a visit time in the future.");
                    return;
                }
                visitTime = Instant.ofEpochMilli(when.getTimeInMillis()).toString();
                button.setText(android.text.format.DateFormat.format("EEE, d MMM · HH:mm", when));
            }, when.get(Calendar.HOUR_OF_DAY), when.get(Calendar.MINUTE), true).show(),
            when.get(Calendar.YEAR), when.get(Calendar.MONTH), when.get(Calendar.DAY_OF_MONTH));
        date.getDatePicker().setMinDate(System.currentTimeMillis()-1000);
        date.show();
    }

    private void clearCall(String message) {
        activeCall = null;
        voicePlaying = false;
        pendingCall = null;
        pendingAction = null;
        callControls.removeAllViews();
        audio.stop();
        assignment.setText(message);
    }

    private void signOutFromWorkspace() {
        final String previous = session;
        signOut();
        if (previous.isEmpty()) return;
        io.execute(() -> {
            try {
                request("/api/native-workers/device/disable", new JSONObject(), previous);
            } catch (Exception unavailable) {
                // Local notifications are already disabled on this phone.
            } finally {
                try { request("/api/auth/logout", new JSONObject(), previous); }
                catch (Exception unavailable) { android.util.Log.w("Poppy", "Could not revoke worker session."); }
            }
        });
    }

    private void signOut() {
        session = "";
        getSharedPreferences("poppy_worker", MODE_PRIVATE).edit().remove("session").putBoolean("callAlerts", false).apply();
        clearCall("");
        login.setVisibility(View.VISIBLE);
        workspace.setVisibility(View.GONE);
        heading.setText("Worker sign-in");
        notice.setText("Use the username assigned by your office.");
    }

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!foreground) return;
            refreshIncoming();
            handler.postDelayed(this, 3000);
        }
    };

    @Override protected void onResume() {
        super.onResume();
        foreground = true;
        updates.start();
        refreshTasks();
        handler.removeCallbacks(poll);
        handler.post(poll);
    }

    @Override protected void onPause() {
        super.onPause();
        foreground = false;
        updates.pause();
        handler.removeCallbacks(poll);
        audio.stop();
    }

    @Override protected void onDestroy() {
        passkeyFlow.cancel();
        io.shutdownNow();
        audio.close();
        super.onDestroy();
    }

    private interface Work { void run() throws Exception; }

    private void task(Work work) {
        io.execute(() -> { try { work.run(); } catch (Exception error) { report(error); } });
    }

    private void report(Exception error) {
        runOnUiThread(() -> {
            if (isDestroyed()) return;
            signingIn = false;
            if ("Session expired".equals(error.getMessage())) signOut();
            notice.setText(error.getMessage() == null ? "Poppy is temporarily unavailable." : error.getMessage());
        });
    }

    static JSONObject object(Object... values) throws Exception {
        JSONObject body = new JSONObject();
        for (int i = 0; i < values.length; i += 2) body.put((String) values[i], values[i+1]);
        return body;
    }

    private JSONObject request(String path, JSONObject body) throws Exception {
        return request(path, body, session);
    }

    private JSONObject request(String path, JSONObject body, String cookie) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(BuildConfig.ORIGIN + path).openConnection();
        connection.setConnectTimeout(6000);
        connection.setReadTimeout(15000);
        connection.setInstanceFollowRedirects(false);
        if (!cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
        connection.setRequestProperty("Accept","application/json");
        try {
            if (body != null) {
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type","application/json");
                try (java.io.OutputStream out = connection.getOutputStream()) {
                    out.write(body.toString().getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = connection.getResponseCode();
            String setCookie = connection.getHeaderField("Set-Cookie");
            String received = setCookie == null ? "" : setCookie.split(";", 2)[0];
            if (path.equals("/api/native-workers/verify") && received.matches("poppy_session=[A-Za-z0-9_-]{43}")) {
                session = received;
                getSharedPreferences("poppy_worker", MODE_PRIVATE).edit().putString("session", session).apply();
            }
            JSONObject result;
            try (InputStream in = status < 400 ? connection.getInputStream() : connection.getErrorStream()) {
                if (in == null) throw new IOException("Could not reach Poppy. Try again.");
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] bytes = new byte[4096];
                for (int len; (len = in.read(bytes)) != -1;) {
                    if (out.size() + len > 500000) throw new IOException("Poppy response was too large.");
                    out.write(bytes,0,len);
                }
                result = new JSONObject(out.toString("UTF-8"));
            }
            if (status == 401 && !path.startsWith("/api/native-workers/")) throw new IOException("Session expired");
            if (status < 200 || status >= 300) throw new IOException(result.optString("error", "Poppy is temporarily unavailable."));
            return result;
        } finally { connection.disconnect(); }
    }
}
