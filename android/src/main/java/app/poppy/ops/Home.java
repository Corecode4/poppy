package app.poppy.ops;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsServiceConnection;
import androidx.browser.customtabs.CustomTabsSession;
import androidx.browser.trusted.TrustedWebActivityIntentBuilder;

public class Home extends Activity {
    private static final int BACKGROUND = 0xfffaf7ff;
    private static final int INK = 0xff231630;
    private static final int PURPLE = 0xff613698;
    private static final int MUTED = 0xff62566f;

    private TextView status;
    private CustomTabsServiceConnection browserConnection;

    @Override
    protected void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BACKGROUND);

        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(page);
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            applyInsets(page, insets);
            return insets;
        });
        setContentView(scroll);

        TextView title = text("poppy.", 46, INK);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        page.addView(title);

        TextView subtitle = text("Property support", 19, MUTED);
        page.addView(subtitle, row(2));

        addAction(page, "Talk to Poppy", "/", true, 30);
        addAction(page, "Worker calls and tasks", "/poppy-staff.html", false, 12);
        addAction(page, "Management office", "/poppy.html", false, 12);

        status = text("", 14, MUTED);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setVisibility(View.GONE);
        page.addView(status, row(16));
        page.addView(text("Poppy " + BuildConfig.VERSION_NAME, 13, MUTED), row(22));

        if (savedState == null) {
            String action = getIntent().getAction();
            if ("app.poppy.ops.OPEN_GUEST".equals(action)) open("/");
            else if ("app.poppy.ops.OPEN_WORKER".equals(action)) open("/poppy-staff.html");
        }
    }

    @SuppressWarnings("deprecation")
    private void applyInsets(View page, WindowInsets insets) {
        page.setPadding(dp(24) + insets.getSystemWindowInsetLeft(),
                dp(26) + insets.getSystemWindowInsetTop(),
                dp(24) + insets.getSystemWindowInsetRight(),
                dp(24) + insets.getSystemWindowInsetBottom());
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private LinearLayout.LayoutParams row(int top) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(top);
        return params;
    }

    private TextView text(String value, int size, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        return view;
    }

    private void addAction(LinearLayout page, String label, String path, boolean primary, int top) {
        Button action = new Button(this);
        action.setText(label);
        action.setTextSize(16);
        action.setTextColor(primary ? Color.WHITE : INK);
        action.setAllCaps(false);
        action.setMinHeight(dp(56));
        GradientDrawable background = new GradientDrawable();
        background.setColor(primary ? PURPLE : 0xffeee4fa);
        background.setCornerRadius(dp(16));
        action.setBackground(new RippleDrawable(ColorStateList.valueOf(0x335c3785), background, null));
        action.setOnClickListener(view -> open(path));
        page.addView(action, row(top));
    }

    private void open(String path) {
        Uri target = Uri.parse(BuildConfig.ORIGIN + path);
        status.setVisibility(View.GONE);
        if (browserConnection != null) return;
        String browser = CustomTabsClient.getPackageName(this, null);
        if (browser != null) {
            browserConnection = new CustomTabsServiceConnection() {
                @Override
                public void onCustomTabsServiceConnected(ComponentName name, CustomTabsClient client) {
                    try {
                        client.warmup(0);
                        CustomTabsSession session = client.newSession(null);
                        if (session == null) openBrowser(target);
                        else new TrustedWebActivityIntentBuilder(target).build(session).launchTrustedWebActivity(Home.this);
                    } catch (ActivityNotFoundException unavailable) {
                        openBrowser(target);
                    } finally {
                        disconnectBrowser();
                    }
                }

                @Override
                public void onServiceDisconnected(ComponentName name) {
                    if (browserConnection == this) {
                        disconnectBrowser();
                        openBrowser(target);
                    }
                }
            };
            if (CustomTabsClient.bindCustomTabsService(this, browser, browserConnection)) return;
            browserConnection = null;
        }
        openBrowser(target);
    }

    private void disconnectBrowser() {
        if (browserConnection != null) {
            unbindService(browserConnection);
            browserConnection = null;
        }
    }

    private void openBrowser(Uri target) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, target));
        } catch (ActivityNotFoundException unavailable) {
            status.setText("Open Poppy with Chrome to use microphone and worker call notifications.");
            status.setVisibility(View.VISIBLE);
        }
    }

    @Override
    protected void onDestroy() {
        disconnectBrowser();
        super.onDestroy();
    }
}
