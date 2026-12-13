package com.mojahid.telegramdrive;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.JavascriptInterface;
import android.webkit.WebViewClient;
import org.json.JSONObject;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;

/**
 * Thin native shell around the bundled Telegram Drive web app.
 * The same HTML/CSS/JS runs here, as an installed PWA on Android,
 * and as a home-screen app on iOS — all syncing through the pinned
 * index document in the user's Telegram channel.
 */
public class MainActivity extends Activity {
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private String pendingSharedText = null;
    private boolean pageLoaded = false;
    private static final int FILE_REQ = 1001;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        web.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // localStorage: token + theme
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        CookieManager.getInstance().setAcceptCookie(true);

        pendingSharedText = sharedTextFrom(getIntent());

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                pageLoaded = true;
                deliverSharedText();
            }
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri url = req.getUrl();
                String u = url.toString();
                // App shell stays inside; everything else (Telegram file
                // downloads etc.) opens in the browser / system viewer.
                if (u.startsWith("file:///android_asset/")) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (Exception ignored) { }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent intent = params.createIntent();
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                try {
                    startActivityForResult(intent, FILE_REQ);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
            } catch (Exception ignored) { }
        });

        // Native bridge used by the JS for background upload keep-alive
        // and streaming chunked downloads to Downloads.
        web.addJavascriptInterface(new DriveBridge(this), "AndroidDrive");

        if (Build.VERSION.SDK_INT >= 33) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 2001);
        }

        if (savedInstanceState == null) {
            web.loadUrl("file:///android_asset/index.html");
        } else {
            web.restoreState(savedInstanceState);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String shared = sharedTextFrom(intent);
        if (shared != null) {
            pendingSharedText = shared;
            deliverSharedText();
        }
    }

    private String sharedTextFrom(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return null;
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        if (text == null) return null;
        return subject != null && !subject.isEmpty() ? subject + " " + text : text;
    }

    private void deliverSharedText() {
        if (!pageLoaded || pendingSharedText == null || web == null) return;
        String js = "window.__tdSharedText && window.__tdSharedText("
                + JSONObject.quote(pendingSharedText) + ")";
        pendingSharedText = null;
        web.evaluateJavascript(js, null);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_REQ && fileCallback != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    result = new Uri[n];
                    for (int i = 0; i < n; i++) result[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    result = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
        }
    }

    /** JS <-> native bridge. Token/channel are mirrored into app-private
     *  SharedPreferences so the download service can call Telegram. */
    public static class DriveBridge {
        private final Context ctx;
        DriveBridge(Context ctx) { this.ctx = ctx.getApplicationContext(); }

        @JavascriptInterface
        public void saveCredentials(String token, String chatId) {
            SharedPreferences prefs = ctx.getSharedPreferences("td", Context.MODE_PRIVATE);
            prefs.edit().putString("token", token).putString("chatId", chatId).apply();
        }

        @JavascriptInterface
        public void startUploadKeepAlive() {
            Intent i = new Intent(ctx, UploadService.class);
            i.setAction(UploadService.ACTION_START);
            startServiceCompat(i);
        }

        @JavascriptInterface
        public void updateUploadProgress(String name, int pct, String text) {
            Intent i = new Intent(ctx, UploadService.class);
            i.setAction(UploadService.ACTION_UPDATE);
            i.putExtra("name", name);
            i.putExtra("pct", pct);
            i.putExtra("text", text);
            try { ctx.startService(i); } catch (Exception ignored) { }
        }

        @JavascriptInterface
        public void stopUploadKeepAlive() {
            Intent i = new Intent(ctx, UploadService.class);
            i.setAction(UploadService.ACTION_STOP);
            try { ctx.startService(i); } catch (Exception ignored) { }
        }

        /* ----- In-app update (v2.7) ----- */

        @JavascriptInterface
        public int getVersionCode() {
            try {
                android.content.pm.PackageInfo info =
                        ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
                return (int) (Build.VERSION.SDK_INT >= 28
                        ? info.getLongVersionCode() : info.versionCode);
            } catch (Exception e) { return 0; }
        }

        /** Android 8+: per-app "install unknown apps" permission. */
        @JavascriptInterface
        public boolean canInstallPackages() {
            if (Build.VERSION.SDK_INT < 26) return true;
            try { return ctx.getPackageManager().canRequestPackageInstalls(); }
            catch (Exception e) { return false; }
        }

        @JavascriptInterface
        public void openInstallPermissionSettings() {
            try {
                Intent i = new Intent(
                        android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + ctx.getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
            } catch (Exception e) {
                try {
                    Intent i = new Intent(
                            android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    ctx.startActivity(i);
                } catch (Exception ignored) { }
            }
        }

        /** Download the new APK (base64 text on GitHub Pages) in the
         *  foreground service, then open the system installer. */
        @JavascriptInterface
        public void downloadAppUpdate(String url, String versionName) {
            Intent i = new Intent(ctx, UploadService.class);
            i.setAction(UploadService.ACTION_APP_UPDATE);
            i.putExtra("url", url);
            i.putExtra("versionName", versionName);
            startServiceCompat(i);
        }

        @JavascriptInterface
        public void downloadParts(String name, String mime, String partsJson) {
            Intent i = new Intent(ctx, UploadService.class);
            i.setAction(UploadService.ACTION_DOWNLOAD);
            i.putExtra("name", name);
            i.putExtra("mime", mime);
            i.putExtra("parts", partsJson);
            startServiceCompat(i);
        }

        private void startServiceCompat(Intent i) {
            try {
                if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
                else ctx.startService(i);
            } catch (Exception ignored) { }
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (web != null) web.saveState(outState);
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }
}
