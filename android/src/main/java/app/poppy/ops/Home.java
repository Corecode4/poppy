package app.poppy.ops;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.view.Gravity;

public class Home extends Activity {
    private static final int MICROPHONE = 41;
    private static final int PHOTO = 42;
    private WebView guest;
    private PermissionRequest microphone;
    private ValueCallback<Uri[]> photo;
    private AndroidUpdates updates;
    private LinearLayout loading;
    private ProgressBar spinner;
    private TextView loadingStatus;
    private Button retry;
    private boolean failed;

    protected boolean isWorkerWorkspace() { return false; }


    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (BuildConfig.WORKER_APP && !isWorkerWorkspace()) {
            startActivity(new Intent(this, WorkerHome.class));
            finish();
            return;
        }
        updates = new AndroidUpdates(this);
        guest = new WebView(this);
        FrameLayout content = new FrameLayout(this);
        content.setBackgroundColor(0xfff7f5fb);
        guest.setBackgroundColor(0xfff7f5fb);
        content.setOnApplyWindowInsetsListener(this::addInsets);
        content.addView(guest, new FrameLayout.LayoutParams(-1, -1));
        loading = new LinearLayout(this);
        loading.setOrientation(LinearLayout.VERTICAL);
        loading.setGravity(Gravity.CENTER);
        loading.setPadding(dp(20), 0, dp(20), 0);
        loading.setBackgroundColor(0xfff7f5fb);
        TextView mark = new TextView(this);
        mark.setText("poppy.");
        mark.setTextColor(0xff6336c8);
        mark.setTextSize(41);
        mark.setTypeface(android.graphics.Typeface.create("sans-serif-black", android.graphics.Typeface.NORMAL));
        mark.setLetterSpacing(-.07f);
        loading.addView(mark);
        spinner = new ProgressBar(this);
        spinner.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(0xff6336c8));
        LinearLayout.LayoutParams spinnerLayout = new LinearLayout.LayoutParams(dp(28), dp(28));
        spinnerLayout.topMargin = dp(14);
        loading.addView(spinner, spinnerLayout);
        loadingStatus = new TextView(this);
        loadingStatus.setTextSize(15);
        loadingStatus.setTextColor(0xff625574);
        loadingStatus.setGravity(Gravity.CENTER);
        loadingStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        loadingStatus.setPadding(0, dp(12), 0, dp(6));
        loading.addView(loadingStatus);
        retry = new Button(this);
        retry.setAllCaps(false);
        retry.setText("Try again");
        retry.setOnClickListener(view -> loadWorkspace());
        loading.addView(retry);
        content.addView(loading, new FrameLayout.LayoutParams(-1, -1));
        setContentView(content);
        content.setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        guest.getSettings().setJavaScriptEnabled(true);
        guest.getSettings().setDomStorageEnabled(true);
        guest.getSettings().setAllowFileAccess(false);
        guest.getSettings().setMediaPlaybackRequiresUserGesture(false);
        guest.setWebViewClient(new WebViewClient() {
            @Override public void onPageCommitVisible(WebView view, String url) {
                if (!failed && poppyOrigin(Uri.parse(url))) loading.setVisibility(View.GONE);
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showOffline();
            }

            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, android.webkit.WebResourceResponse error) {
                if (request.isForMainFrame() && error.getStatusCode() >= 400) showOffline();
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (isWorkerWorkspace()) {
                    if ("https".equals(url.getScheme()) && "www.google.com".equals(url.getHost())
                            && "/maps/dir/".equals(url.getPath()) && request.hasGesture()) {
                        try { startActivity(new Intent(Intent.ACTION_VIEW, url)); }
                        catch (ActivityNotFoundException ignored) {}
                        return true;
                    }
                    return !poppyOrigin(url) || !"/worker".equals(url.getPath());
                }
                return !poppyOrigin(url) || !("/".equals(url.getPath()) || "/poppy-app.html".equals(url.getPath()));
            }
        });
        guest.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> {
                    if (!poppyOrigin(request.getOrigin()) || request.getResources().length != 1 ||
                            !PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(request.getResources()[0])) {
                        request.deny();
                    } else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                    } else if (microphone == null) {
                        microphone = request;
                        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, MICROPHONE);
                    } else {
                        request.deny();
                    }
                });
            }

            @Override public void onPermissionRequestCanceled(PermissionRequest request) {
                if (microphone == request) microphone = null;
            }

            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                                        FileChooserParams parameters) {
                if (photo != null) photo.onReceiveValue(null);
                photo = callback;
                Intent picker = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("image/*").putExtra(Intent.EXTRA_MIME_TYPES,
                                new String[]{"image/jpeg", "image/png", "image/webp"});
                try {
                    startActivityForResult(picker, PHOTO);
                } catch (ActivityNotFoundException unavailable) {
                    photo = null;
                    callback.onReceiveValue(null);
                }
                return true;
            }
        });
        showLoading();
        if (state == null || guest.restoreState(state) == null) loadWorkspace();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void showLoading() {
        failed = false;
        loading.setVisibility(View.VISIBLE);
        spinner.setVisibility(View.VISIBLE);
        loadingStatus.setText("Opening guest support…");
        retry.setVisibility(View.GONE);
    }

    private void loadWorkspace() {
        showLoading();
        if (!isWorkerWorkspace()) {
            guest.loadUrl(BuildConfig.ORIGIN + "/?surface=android");
            return;
        }
        String session = getSharedPreferences("poppy_worker", MODE_PRIVATE).getString("session", "");
        if (!session.matches("poppy_session=[A-Za-z0-9_-]{43}")) { finish(); return; }
        android.webkit.CookieManager.getInstance().setCookie(BuildConfig.ORIGIN,
                session + "; Path=/; Secure; HttpOnly; SameSite=Lax", ok -> {
                    if (isDestroyed() || isFinishing()) return;
                    if (Boolean.TRUE.equals(ok)) guest.loadUrl(BuildConfig.ORIGIN + "/worker?surface=android");
                    else showOffline();
                });
    }

    private void showOffline() {
        failed = true;
        loading.setVisibility(View.VISIBLE);
        spinner.setVisibility(View.GONE);
        loadingStatus.setText("Poppy couldn’t connect. Check your connection and try again.");
        retry.setVisibility(View.VISIBLE);
    }

    private boolean poppyOrigin(Uri url) {
        return "https".equals(url.getScheme()) && Uri.parse(BuildConfig.ORIGIN).getHost().equals(url.getHost())
                && (url.getPort() == -1 || url.getPort() == 443) && url.getUserInfo() == null;
    }

    @SuppressWarnings("deprecation")
    private WindowInsets addInsets(View view, WindowInsets insets) {
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
        } else {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
        }
        return insets;
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode != MICROPHONE || microphone == null) return;
        PermissionRequest request = microphone;
        microphone = null;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            request.deny();
        }
    }

    @Override protected void onActivityResult(int requestCode, int result, Intent data) {
        super.onActivityResult(requestCode, result, data);
        if (requestCode != PHOTO || photo == null) return;
        ValueCallback<Uri[]> callback = photo;
        photo = null;
        Uri selected = data == null ? null : data.getData();
        callback.onReceiveValue(result == RESULT_OK && selected != null && "content".equals(selected.getScheme())
                ? new Uri[]{selected} : null);
    }

    @Override protected void onResume() {
        super.onResume();
        if (updates != null) updates.start();
    }
    @Override protected void onPause() {
        if (updates != null) updates.pause();
        super.onPause();
    }
    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (guest != null) guest.saveState(state);
    }
    @Override protected void onDestroy() {
        if (photo != null) photo.onReceiveValue(null);
        if (microphone != null) microphone.deny();
        if (guest != null) guest.destroy();
        super.onDestroy();
    }
}
