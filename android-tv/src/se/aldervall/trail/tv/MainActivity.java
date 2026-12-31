package se.aldervall.trail.tv;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * Trail Live TV: fullscreen WebView locked strictly to the Trail Live Memory Map (/tv).
 * Displays the real-time constellation graph with a simple project dropdown and TV pairing.
 */
public class MainActivity extends Activity {
    private static final long RETRY_MS = 5000;
    private static final long BACK_EXIT_WINDOW_MS = 2000;

    private static final int TRAIL_NIGHT = Color.rgb(5, 9, 18);
    private static final int SPLASH_WHITE = Color.rgb(248, 250, 252);
    private static final int SPLASH_CORAL = Color.rgb(229, 83, 75);
    private static final int SPLASH_SKY = Color.rgb(56, 189, 248);
    private static final int SPLASH_MUTED = Color.rgb(148, 163, 184);

    private final Handler handler = new Handler(Looper.getMainLooper());
    private WebView web;
    private LinearLayout overlay;
    private TextView status;
    private Uri entry;
    private boolean pageFailed;
    private boolean paused;
    private long lastBackPress;

    private final Runnable retry = new Runnable() {
        @Override
        public void run() {
            load();
        }
    };

    private final LoadWatch watch = new LoadWatch();
    private final Runnable hung = new Runnable() {
        @Override
        public void run() {
            int attempt = watch.hung();
            web.stopLoading();
            load();
            status.setText(getString(R.string.slow, attempt));
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        entry = Uri.parse(getString(R.string.tv_url));

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(TRAIL_NIGHT);

        web = new WebView(this);
        web.setBackgroundColor(TRAIL_NIGHT);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setTextZoom(100);
        s.setBuiltInZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(false);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            cookies.setAcceptThirdPartyCookies(web, true);
        }

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int percent) {
                if (watch.progressed(percent)) restartWatch();
            }
        });
        web.setWebViewClient(new LiveMapOnlyClient());
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        overlay = new LinearLayout(this);
        overlay.setOrientation(LinearLayout.VERTICAL);
        overlay.setGravity(Gravity.CENTER);
        overlay.setBackgroundColor(TRAIL_NIGHT);
        int pad = dp(32);
        overlay.setPadding(pad, pad, pad, pad);

        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.splash_mark);
        mark.setContentDescription(getString(R.string.app_name));
        int markSize = dp(128);
        overlay.addView(mark, new LinearLayout.LayoutParams(markSize, markSize));

        SpannableString brandText = new SpannableString("Trail Live");
        brandText.setSpan(new ForegroundColorSpan(SPLASH_WHITE), 0, 5, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        brandText.setSpan(new ForegroundColorSpan(SPLASH_CORAL), 6, 10, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);

        TextView brand = new TextView(this);
        brand.setText(brandText);
        brand.setTypeface(Typeface.DEFAULT_BOLD);
        brand.setTextSize(TypedValue.COMPLEX_UNIT_SP, 36);
        brand.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams brandParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        brandParams.topMargin = dp(14);
        overlay.addView(brand, brandParams);

        status = new TextView(this);
        status.setText(R.string.connecting);
        status.setTextColor(SPLASH_MUTED);
        status.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        status.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams statusParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        statusParams.topMargin = dp(10);
        overlay.addView(status, statusParams);

        root.addView(overlay, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        setContentView(root);
        load();
    }

    /** Loads the TV page, and starts over when the load hangs without an error. */
    private void load() {
        pageFailed = false;
        watch.begin();
        restartWatch();
        web.loadUrl(entry.toString());
    }

    private void restartWatch() {
        handler.removeCallbacks(hung);
        if (!paused && watch.isWaiting()) handler.postDelayed(hung, watch.waitMs());
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    /**
     * Lock the TV app strictly to /tv (live memory map), allowing OIDC auth redirect only if
     * the user chooses SSO, and bouncing landing page redirects straight back to /tv.
     */
    private boolean isAllowed(Uri uri) {
        if (uri == null || uri.getScheme() == null) return false;
        String host = uri.getAuthority();
        if (entry.getScheme().equals(uri.getScheme()) && entry.getAuthority().equals(host)) {
            String path = uri.getPath() == null ? "" : uri.getPath();
            return path.equals("/tv")
                    || path.equals("/tv/")
                    || path.startsWith("/api/v1/auth/oidc/");
        }
        return false;
    }

    private boolean guard(WebView view, Uri uri) {
        if (isAllowed(uri)) return false;
        view.loadUrl(entry.toString());
        return true;
    }

    private void showOffline() {
        pageFailed = true;
        watch.stop();
        handler.removeCallbacks(hung);
        status.setText(R.string.offline);
        status.setTextColor(SPLASH_SKY);
        overlay.setVisibility(View.VISIBLE);
        handler.removeCallbacks(retry);
        if (!paused) handler.postDelayed(retry, RETRY_MS); // onResume loads a failed page again
    }

    private class LiveMapOnlyClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return guard(view, request.getUrl());
        }

        @Override
        @SuppressWarnings("deprecation")
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return guard(view, Uri.parse(url));
        }

        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            watch.pageStarted();
            if (pageFailed) return; // an HTTP error can be reported before the page starts
            status.setText(R.string.connecting);
            status.setTextColor(SPLASH_MUTED);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                CookieManager.getInstance().flush();
            }
            if (!pageFailed && watch.pageFinished()) {
                handler.removeCallbacks(hung);
                overlay.setVisibility(View.GONE);
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) showOffline();
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (request.isForMainFrame() && response.getStatusCode() >= 500) showOffline();
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) showOffline();
        }

        /** A WebView without its renderer is unusable: start over with a new one, or Android ends the app. */
        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            recreate();
            return true;
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_MENU || keyCode == KeyEvent.KEYCODE_INFO) {
            web.evaluateJavascript(
                    "var s=document.getElementById('tvProjectSelect');if(s){s.focus();}", null);
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            long now = System.currentTimeMillis();
            if (now - lastBackPress < BACK_EXIT_WINDOW_MS) {
                finish();
            } else {
                lastBackPress = now;
                Toast.makeText(this, R.string.press_back_again, Toast.LENGTH_SHORT).show();
            }
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (!hasFocus) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController insets = getWindow().getInsetsController();
            if (insets != null) {
                insets.hide(WindowInsets.Type.systemBars());
                insets.setSystemBarsBehavior(
                        WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        paused = false;
        if (pageFailed) {
            load();
        } else {
            restartWatch();
        }
    }

    @Override
    protected void onPause() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            CookieManager.getInstance().flush();
        }
        paused = true; // no retry or hang timer runs while another app is shown
        handler.removeCallbacks(retry);
        handler.removeCallbacks(hung);
        web.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(retry);
        handler.removeCallbacks(hung);
        if (web != null) {
            web.destroy();
        }
        super.onDestroy();
    }
}
