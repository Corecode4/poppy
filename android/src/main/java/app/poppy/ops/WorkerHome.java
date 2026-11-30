package app.poppy.ops;

import android.Manifest;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.DatePickerDialog;
import android.app.TimePickerDialog;
import android.app.NotificationManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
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
import java.util.HashMap;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.time.Instant;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

public final class WorkerHome extends Activity {
    private static final int INK = 0xff24163a;
    private static final int MUTED = 0xff625574;
    private static final int ACCENT = 0xff6336c8;
    private static final int SURFACE = 0xfff7f3fc;
    private static final int BORDER = 0xffe7ddf0;
    private static final int WHITE = 0xffffffff;
    private final ExecutorService callPoll = Executors.newSingleThreadExecutor();
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final CancellationSignal passkeyFlow = new CancellationSignal();
    private ScrollView scroll;
    private LinearLayout body;
    private LinearLayout callPanel;
    private LinearLayout replyActions;
    private LinearLayout login;
    private LinearLayout workspace;
    private EditText username;
    private EditText setupCode;
    private TextView notice;
    private TextView heading;
    private TextView assignment;
    private TextView replyStatus;
    private LinearLayout taskList;
    private LinearLayout callControls;
    private Button enroll;
    private Button allowAlerts;
    private Button speakReply;
    private Button sendReply;
    private boolean sendingReply;
    private String taskContent = "";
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
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        getWindow().setStatusBarColor(SURFACE);
        getWindow().setNavigationBarColor(SURFACE);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        scroll.setBackgroundColor(SURFACE);
        body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setFocusableInTouchMode(true);
        scroll.addView(body);
        scroll.setOnApplyWindowInsetsListener((view, insets) -> pad(body, insets));
        setContentView(scroll);
        audio = new NativeWorkerAudio(this);

        LinearLayout masthead = card(body, 0xff35234e, 0);
        GradientDrawable backdrop = new GradientDrawable(GradientDrawable.Orientation.TL_BR,
                new int[]{0xff271632, 0xff523168, 0xff624183});
        backdrop.setCornerRadius(dp(22));
        masthead.setBackground(backdrop);
        masthead.setPadding(dp(23), dp(17), dp(23), dp(20));
        TextView brand = label(masthead, "poppy.", 23);
        brand.setTextColor(0xffe9d4ff);
        brand.setTypeface(Typeface.create("sans-serif-black", Typeface.NORMAL));
        brand.setLetterSpacing(-.055f);
        heading = label(masthead, "Worker sign-in", 32);
        heading.setTextColor(WHITE);
        heading.setTypeface(Typeface.create("serif", Typeface.NORMAL));
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        notice = label(masthead, "Use your username and device passkey. New workers can join with an office invitation.", 15);
        notice.setTextColor(0xffede3f4);
        notice.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        login = card(body, WHITE, BORDER);
        login.setPadding(dp(20), dp(18), dp(20), dp(14));
        label(login, "Worker username", 14).setTypeface(Typeface.DEFAULT_BOLD);
        username = input(login, "Poppy username", true);
        username.setText(getSharedPreferences("poppy_worker", MODE_PRIVATE).getString("username", ""));
        primary(login, "Sign in with passkey", () -> beginPasskey(false));
        setupCode = input(login, "One-time setup code", true);
        setupCode.setVisibility(View.GONE);
        enroll = button(login, "Set up my passkey", () -> {
            if (setupCode.getVisibility() != View.VISIBLE) {
                setupCode.setVisibility(View.VISIBLE);
                setupCode.requestFocus();
                enroll.setText("Create passkey");
            } else beginPasskey(true);
        });
        LinearLayout passwordBox = column(login);
        EditText emailField = input(passwordBox, "Worker email", true);
        emailField.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        EditText passwordField = input(passwordBox, "Worker password", true);
        passwordField.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
        primary(passwordBox, "Sign in with password", () -> {
            String email = emailField.getText().toString().trim();
            String password = passwordField.getText().toString();
            if (signingIn) return;
            signingIn = true;
            task(() -> {
                JSONObject user = request("/api/auth/worker-password", object("email", email, "password", password)).getJSONObject("user");
                String handle = user.getString("handle");
                runOnUiThread(() -> {
                    signingIn = false;
                    username.setText(handle);
                    passwordField.setText("");
                    getSharedPreferences("poppy_worker", MODE_PRIVATE).edit().putString("username", handle).apply();
                    enterWorkspace();
                });
            });
        });
        passwordBox.setVisibility(View.GONE);
        button(login, "Use worker email and password", () -> {
            passwordBox.setVisibility(View.VISIBLE);
            emailField.requestFocus();
        });
        workspace = column(body);
        workspace.setVisibility(View.GONE);
        callPanel = card(workspace, 0xffefe6ff, 0xffdbcbfb);
        TextView callTitle = label(callPanel, "Worker call", 15);
        callTitle.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        callTitle.setTextColor(0xff4f249e);
        assignment = label(callPanel, "", 17);
        assignment.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        replyStatus = label(callPanel, "", 14);
        replyStatus.setTextColor(0xff4f249e);
        replyStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        replyStatus.setVisibility(View.GONE);
        callControls = column(callPanel);
        replyActions = column(callPanel);
        primary(workspace, "Open workday, schedule and map", () -> startActivity(new Intent(this, WorkerWorkspace.class)));
        allowAlerts = button(workspace, "Enable native calls", this::enableAlerts);
        TextView tasksHeading = label(workspace, "Assigned tasks", 22);
        tasksHeading.setAccessibilityHeading(true);
        tasksHeading.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        taskList = column(workspace);
        label(taskList, "Loading assignments…", 15).setTextColor(MUTED);
        button(workspace, "Sign out", this::signOutFromWorkspace);
        callPanel.setVisibility(View.GONE);

        button(workspace, "Phone call notification settings", () -> NativeCallAlerts.openSettings(this));
        if (!session.isEmpty()) enterWorkspace();
        receiveIntent(getIntent());
    }

    @SuppressWarnings("deprecation")
    private WindowInsets pad(LinearLayout target, WindowInsets insets) {
        int padding = dp(20);
        if (Build.VERSION.SDK_INT >= 30) {
            android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
            target.setPadding(padding + bars.left, dp(8) + bars.top, padding + bars.right, padding + bars.bottom);
        } else {
            target.setPadding(padding + insets.getSystemWindowInsetLeft(), dp(8) + insets.getSystemWindowInsetTop(),
                    padding + insets.getSystemWindowInsetRight(), padding + insets.getSystemWindowInsetBottom());
        }
        return insets;
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable surface(int color, int stroke, int radius) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(radius));
        if (stroke != 0) drawable.setStroke(dp(1), stroke);
        return drawable;
    }

    private LinearLayout column(LinearLayout parent) {
        LinearLayout section = new LinearLayout(this);
        section.setOrientation(LinearLayout.VERTICAL);
        parent.addView(section);
        return section;
    }

    private LinearLayout card(LinearLayout parent, int color, int stroke) {
        LinearLayout section = column(parent);
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.setMargins(0, dp(10), 0, dp(6));
        section.setLayoutParams(layout);
        section.setBackground(surface(color, stroke, 20));
        section.setPadding(dp(14), dp(11), dp(14), dp(13));
        return section;
    }

    private TextView label(LinearLayout parent, String title, int size) {
        TextView text = new TextView(this);
        text.setText(title);
        text.setTextSize(size);
        text.setTextColor(INK);
        text.setPadding(0, dp(5), 0, dp(5));
        parent.addView(text);
        return text;
    }

    private EditText input(LinearLayout parent, String hint, boolean singleLine) {
        EditText field = new EditText(this);
        field.setHint(hint);
        field.setSingleLine(singleLine);
        if (!singleLine) {
            field.setMinLines(2);
            field.setMaxLines(4);
        }
        field.setTextColor(INK);
        field.setHintTextColor(MUTED);
        field.setTextSize(16);
        field.setPadding(dp(12), dp(9), dp(12), dp(9));
        field.setBackground(surface(WHITE, BORDER, 12));
        field.setMinHeight(dp(48));
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.setMargins(0, dp(5), 0, dp(5));
        parent.addView(field, layout);
        return field;
    }

    private Button button(LinearLayout parent, String title, Runnable task) {
        return action(parent, title, task, false);
    }

    private Button primary(LinearLayout parent, String title, Runnable task) {
        return action(parent, title, task, true);
    }

    private Button action(LinearLayout parent, String title, Runnable task, boolean primary) {
        Button action = new Button(this);
        action.setText(title);
        action.setAllCaps(false);
        action.setTextColor(primary ? WHITE : ACCENT);
        action.setTextSize(15);
        action.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        action.setMinHeight(dp(48));
        action.setPadding(dp(12), dp(8), dp(12), dp(8));
        action.setBackgroundTintList(null);
        action.setStateListAnimator(null);
        action.setBackground(new RippleDrawable(ColorStateList.valueOf(0x226336c8),
                surface(primary ? ACCENT : WHITE, primary ? 0 : BORDER, 13), null));
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.setMargins(0, dp(6), 0, 0);
        parent.addView(action, layout);
        action.setOnClickListener(view -> task.run());
        return action;
    }

    private void showCallPanel() {
        callPanel.setVisibility(View.VISIBLE);
        if (ValueAnimator.areAnimatorsEnabled()) {
            callPanel.setAlpha(.72f);
            callPanel.setTranslationY(dp(8));
            callPanel.animate().alpha(1f).translationY(0f).setDuration(180).start();
        }
        callPanel.post(() -> {
            if (callPanel.getVisibility() == View.VISIBLE) scroll.scrollTo(0, callPanel.getTop() - dp(8));
        });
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
        heading.setText("Your workday");
        login.setVisibility(View.GONE);
        workspace.setVisibility(View.VISIBLE);
        notice.setText("Signed in as @" + username.getText().toString());
        refreshIncoming();
        refreshTasks();
        if (getSharedPreferences("poppy_worker", MODE_PRIVATE).getBoolean("callAlerts", false)) registerDevice();
        else if (!getSharedPreferences("poppy_worker", MODE_PRIVATE).getBoolean("alertsOffered", false)) {
            getSharedPreferences("poppy_worker", MODE_PRIVATE).edit().putBoolean("alertsOffered", true).apply();
            enableAlerts();
        }
    }

    boolean hasActiveCall() { return activeCall != null || pendingCall != null; }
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
        if (results.length == 0 || results[0] != PackageManager.PERMISSION_GRANTED) {
            if (code == 4) notice.setText("Allow notifications in Android settings for Poppy Worker, then tap Enable native calls.");
            return;
        }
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
                String content = String.valueOf(issues) + '|' + String.valueOf(updates);
                Map<String, List<String>> notesByIssue = new HashMap<>();
                for (int index = 0; updates != null && index < updates.length(); index++) {
                    JSONObject update = updates.optJSONObject(index);
                    if (update != null && "guest_message".equals(update.optString("kind"))) {
                        notesByIssue.computeIfAbsent(update.optString("issueId"), key -> new ArrayList<>()).add(update.optString("body"));
                    }
                }
                runOnUiThread(() -> {
                    if (!currentSession.equals(session) || isDestroyed() || content.equals(taskContent)) return;
                    taskContent = content;
                    taskList.removeAllViews();
                    for (int i = 0; issues != null && i < Math.min(issues.length(), 20); i++) {
                        JSONObject issue = issues.optJSONObject(i);
                        if (issue == null) continue;
                        LinearLayout item = card(taskList, WHITE, BORDER);
                        boolean done = "done".equals(issue.optString("state"));
                        boolean urgent = !done && (issue.optBoolean("followupDue") || "urgent".equals(issue.optString("urgency")));
                        String state = done ? "Resolved" : urgent ? "Needs attention" :
                                "progress".equals(issue.optString("state")) ? "In progress" : "Awaiting action";
                        TextView property = label(item, issue.optString("propertyCode") + "  ·  " + state, 13);
                        property.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
                        property.setTextColor(done ? 0xff176944 : urgent ? 0xff9d263d : 0xff81510d);
                        android.widget.ProgressBar progress = new android.widget.ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
                        progress.setMax(3);
                        String stage = issue.optString("state");
                        progress.setProgress(done ? 3 : "progress".equals(stage) ? 2 : "waiting".equals(stage) ? 1 : 0);
                        progress.setContentDescription("Ticket progress: " + stage);
                        item.addView(progress);
                        label(item, issue.optString("problem"), 17);
                        List<String> notes = notesByIssue.get(issue.optString("id"));
                        if (notes != null) for (String note : notes) label(item, note, 14).setTextColor(MUTED);
                    }
                    if (issues == null || issues.length() == 0) {
                        label(card(taskList, WHITE, BORDER), "No assigned tasks yet.", 15).setTextColor(MUTED);
                    }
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
        callPoll.execute(() -> {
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
            } catch (Exception error) {
                runOnUiThread(() -> { if (currentSession.equals(session)) report(error); });
            } finally { runOnUiThread(() -> loadingCall = false); }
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
            replyActions.removeAllViews();
            assignment.setText("Incoming Poppy call");
            showReplyStatus("");
            primary(callControls, "Answer", () -> signal(id, "accept", null));
            button(callControls, "Decline", () -> signal(id, "decline", null));
            showCallPanel();
        } else {
            if (id.equals(activeCall) && voicePlaying) return;
            activeCall = id;
            voicePlaying = true;
            getSystemService(NotificationManager.class).cancel(id,1);
            callControls.removeAllViews();
            String instructions = selected.isNull("question") ? selected.optString("instructions") : selected.optString("question");
            assignment.setText(instructions);
            showReplyStatus("");
            replyBox = input(callControls, "Type your update", false);
            visitTime = null;
            replyActions.removeAllViews();
            speakReply = button(replyActions, "Speak reply", this::recordReply);
            sendReply = primary(replyActions, "Send update", () -> signal(id, "ai-reply", replyBox.getText().toString()));
            Button visit = button(replyActions, "Set visit time", () -> {});
            visit.setOnClickListener(view -> pickVisitTime(visit));
            button(replyActions, "End call", () -> signal(id, "end", null));
            showCallPanel();
            audio.speak(instructions);
        }
    }

    private void showReplyStatus(String message) {
        replyStatus.setText(message);
        replyStatus.setVisibility(message.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private void signal(String id, String type, String reply) {
        if ("ai-reply".equals(type) && (reply == null || reply.trim().isEmpty())) {
            showReplyStatus("Say or type a reply before sending.");
            return;
        }
        if (sendingReply) return;
        sendingReply = true;
        if (sendReply != null) { sendReply.setEnabled(false); sendReply.setAlpha(.6f); }
        if ("ai-reply".equals(type) && replyBox != null) {
            showReplyStatus("Saving your update…");
            getSystemService(InputMethodManager.class).hideSoftInputFromWindow(replyBox.getWindowToken(), 0);
            replyBox.clearFocus();
        }
        final String appointment = visitTime;
        final String callSession = session;
        task(() -> {
          try {
            JSONObject message = object("callId",id,"type",type);
            if (reply != null) message.put("reply",reply);
            if ("ai-reply".equals(type)) {
                message.put("dialogue", true);
                if (appointment != null) message.put("appointmentAt", appointment);
            }
            JSONObject result = request("/api/signal", message, callSession);
            runOnUiThread(() -> {
                if (!callSession.equals(session) || isDestroyed()) return;
                String question = result.optString("question");
                if (!question.isEmpty() && id.equals(activeCall)) {
                    assignment.setText(question);
                    showReplyStatus("");
                    replyBox.setText("");
                    visitTime = null;
                    showCallPanel();
                    audio.speak(question);
                } else if ("accept".equals(type)) {
                    activeCall = null;
                    pendingCall = null; pendingAction = null;
                    refreshIncoming();
                } else {
                    String status = "ai-reply".equals(type) ? "Worker update saved." : "Call ended.";
                    clearCall(status);
                    notice.setText(status);
                    scroll.scrollTo(0, 0);
                    refreshTasks();
                }
            });
          } catch (Exception error) {
            runOnUiThread(() -> {
                if (callSession.equals(session) && id.equals(activeCall)) showReplyStatus(
                        error.getMessage() == null ? "Could not save your update." : error.getMessage());
            });
            throw error;
          } finally {
            runOnUiThread(() -> {
                sendingReply = false;
                if (sendReply != null) { sendReply.setEnabled(true); sendReply.setAlpha(1f); }
            });
          }
        });
    }

    private void recordReply() {
        if (activeCall == null) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 5);
            return;
        }
        if (audio.isRecording()) {
            audio.finishRecording();
            speakReply.setText("Transcribing…");
            showReplyStatus("Transcribing your reply…");
            speakReply.setEnabled(false);
            return;
        }
        String id = activeCall;
        showReplyStatus("Listening. Pause when you finish.");
        speakReply.setText("Finish speaking");
        scroll.post(() -> {
            if (speakReply != null && callPanel.getVisibility() == View.VISIBLE) {
                int targetY = Math.max(0, callPanel.getTop() + replyActions.getTop() - dp(12));
                scroll.smoothScrollTo(0, targetY);
            }
        });
        audio.listen(text -> {
            if (!id.equals(activeCall)) return;
            speakReply.setText("Speak reply");
            speakReply.setEnabled(true);
            if (text.isEmpty()) showReplyStatus("I did not catch a reply. Speak again or type it.");
            else {
                replyBox.setText(text);
                showReplyStatus("Review your reply, then send the update.");
            }
        }, error -> {
            if (!id.equals(activeCall)) return;
            speakReply.setText("Speak reply");
            speakReply.setEnabled(true);
            showReplyStatus(error);
        });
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
        if (activeCall != null) getSystemService(NotificationManager.class).cancel(activeCall, 1);
        activeCall = null;
        voicePlaying = false;
        pendingCall = null;
        pendingAction = null;
        callControls.removeAllViews();
        replyActions.removeAllViews();
        callPanel.animate().cancel();
        callPanel.setVisibility(View.GONE);
        showReplyStatus("");
        sendReply = null;
        speakReply = null;
        replyBox = null;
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
        android.webkit.CookieManager.getInstance().setCookie(BuildConfig.ORIGIN, "poppy_session=; Path=/; Max-Age=0; Secure; HttpOnly");
        getSharedPreferences("poppy_worker", MODE_PRIVATE).edit().remove("session").putBoolean("callAlerts", false).apply();
        clearCall("");
        taskContent = "";
        taskList.removeAllViews();
        label(taskList, "Loading assignments…", 15).setTextColor(MUTED);
        allowAlerts.setText("Enable native calls");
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
        if (speakReply != null) {
            speakReply.setText("Speak reply");
            speakReply.setEnabled(true);
        }
    }

    @Override protected void onDestroy() {
        passkeyFlow.cancel();
        callPoll.shutdownNow();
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
            if ((path.equals("/api/native-workers/verify") || path.equals("/api/auth/worker-password")) && status == 200 && received.matches("poppy_session=[A-Za-z0-9_-]{43}")) {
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
