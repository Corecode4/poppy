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
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

public class Home extends Activity {
    private static final int MICROPHONE = 41;
    private static final int PHOTO = 42;
    private WebView guest;
    private PermissionRequest microphone;
    private ValueCallback<Uri[]> photo;
    private AndroidUpdates updates;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (BuildConfig.WORKER_APP) {
            startActivity(new Intent(this, WorkerHome.class));
            finish();
            return;
        }
        updates = new AndroidUpdates(this);
        guest = new WebView(this);
        FrameLayout content = new FrameLayout(this);
        content.setBackgroundColor(0xfff6f2f8);
        content.setOnApplyWindowInsetsListener(this::addInsets);
        content.addView(guest, new FrameLayout.LayoutParams(-1, -1));
        setContentView(content);
        content.setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        guest.getSettings().setJavaScriptEnabled(true);
        guest.getSettings().setDomStorageEnabled(true);
        guest.getSettings().setAllowFileAccess(false);
        guest.getSettings().setMediaPlaybackRequiresUserGesture(false);
        guest.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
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
        if (state == null || guest.restoreState(state) == null) guest.loadUrl(BuildConfig.ORIGIN + "/?surface=android");
    }

    private boolean poppyOrigin(Uri url) {
        return "https".equals(url.getScheme()) && Uri.parse(BuildConfig.ORIGIN).getHost().equals(url.getHost())
                && (url.getPort() == -1 || url.getPort() == 443) && url.getUserInfo() == null;
    }

    @SuppressWarnings("deprecation")
    private WindowInsets addInsets(View view, WindowInsets insets) {
        view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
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
