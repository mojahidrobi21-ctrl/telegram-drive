package com.mojahid.telegramdrive;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.MediaStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Foreground service that keeps uploads alive in the background.
 *
 * The upload itself runs in the WebView JS (same code as the PWA);
 * this service holds a foreground notification + partial wake lock so
 * Android does not freeze/kill the process when the app is minimized
 * or the screen is off. It also performs chunked-file downloads
 * natively, streaming parts straight to Downloads so a 2GB file never
 * sits in WebView memory.
 *
 * Honest limits: if the user swipes the app away from Recents (or the
 * phone restarts / OEM battery killer intervenes), the process can
 * still die. Upload progress is persisted by the JS side, so picking
 * the same file again resumes from the missing parts.
 */
public class UploadService extends Service {
    public static final String ACTION_START = "com.mojahid.telegramdrive.START_KEEPALIVE";
    public static final String ACTION_UPDATE = "com.mojahid.telegramdrive.UPDATE_PROGRESS";
    public static final String ACTION_STOP = "com.mojahid.telegramdrive.STOP_KEEPALIVE";
    public static final String ACTION_DOWNLOAD = "com.mojahid.telegramdrive.DOWNLOAD_PARTS";
    public static final String ACTION_APP_UPDATE = "com.mojahid.telegramdrive.APP_UPDATE";

    private static final String CHANNEL_ID = "telegram_drive_uploads";
    private static final int NOTIF_UPLOAD = 1;
    private static final int NOTIF_DOWNLOAD = 2;
    private static final int NOTIF_UPDATE = 3;

    private PowerManager.WakeLock wakeLock;
    private boolean keepAliveActive = false;
    private boolean downloadActive = false;
    private String upName = "Telegram Drive";
    private int upPct = 0;
    private String upText = "";

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm != null) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "Upload / Download", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Telegram Drive upload ও download-এর progress");
            nm.createNotificationChannel(ch);
        }
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,
                    "TelegramDrive:UploadWakeLock");
            wakeLock.setReferenceCounted(false);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_START.equals(action)) {
            keepAliveActive = true;
            acquireWakeLock();
            startForeground(NOTIF_UPLOAD, uploadNotification());
        } else if (ACTION_UPDATE.equals(action)) {
            upName = intent.getStringExtra("name");
            if (upName == null) upName = "Telegram Drive";
            upPct = intent.getIntExtra("pct", 0);
            upText = intent.getStringExtra("text");
            if (upText == null) upText = "";
            if (keepAliveActive) notify(NOTIF_UPLOAD, uploadNotification());
        } else if (ACTION_STOP.equals(action)) {
            keepAliveActive = false;
            maybeStop();
        } else if (ACTION_DOWNLOAD.equals(action)) {
            final String name = intent.getStringExtra("name");
            final String mime = intent.getStringExtra("mime");
            final String partsJson = intent.getStringExtra("parts");
            downloadActive = true;
            acquireWakeLock();
            startForeground(NOTIF_DOWNLOAD, downloadNotification(name, 0, "Download শুরু হচ্ছে…"));
            new Thread(() -> downloadParts(name, mime, partsJson)).start();
        } else if (ACTION_APP_UPDATE.equals(action)) {
            final String url = intent.getStringExtra("url");
            final String versionName = intent.getStringExtra("versionName");
            downloadActive = true;
            acquireWakeLock();
            startForeground(NOTIF_UPDATE, downloadNotification(
                    "Telegram Drive update", 0, "নতুন version download হচ্ছে…"));
            new Thread(() -> downloadAppUpdate(url, versionName)).start();
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public void onDestroy() {
        releaseWakeLock();
        super.onDestroy();
    }

    private void acquireWakeLock() {
        try { if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire(6 * 60 * 60 * 1000L); }
        catch (Exception ignored) { }
    }

    private void releaseWakeLock() {
        try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); }
        catch (Exception ignored) { }
    }

    private void maybeStop() {
        if (!keepAliveActive && !downloadActive) {
            releaseWakeLock();
            stopForeground(true);
            stopSelf();
        } else if (!keepAliveActive) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIF_UPLOAD);
        }
    }

    private PendingIntent openAppIntent() {
        Intent i = new Intent(this, MainActivity.class);
        i.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(this, 0, i, flags);
    }

    private Notification.Builder baseBuilder() {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        return b.setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentIntent(openAppIntent())
                .setOngoing(true)
                .setOnlyAlertOnce(true);
    }

    private Notification uploadNotification() {
        String text = upText.isEmpty()
                ? "Upload হচ্ছে… " + upPct + "% — app বন্ধ করলেও চলবে"
                : upText;
        return baseBuilder()
                .setContentTitle(upName)
                .setContentText(text)
                .setProgress(100, upPct, upPct <= 0)
                .build();
    }

    private Notification downloadNotification(String name, int pct, String text) {
        return baseBuilder()
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(name != null ? name : "Download")
                .setContentText(text)
                .setProgress(100, pct, pct <= 0)
                .build();
    }

    private void notify(int id, Notification n) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(id, n);
    }

    private void finalNotification(String title, String text) {
        Notification n = baseBuilder()
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(false)
                .setProgress(0, 0, false)
                .build();
        notify(NOTIF_DOWNLOAD + 10, n);
    }

    /* ---------- Native chunked download: stream parts to Downloads ---------- */

    private void downloadParts(String name, String mime, String partsJson) {
        String safeName = (name == null || name.isEmpty()) ? "download" : name;
        try {
            SharedPreferences prefs = getSharedPreferences("td", MODE_PRIVATE);
            String token = prefs.getString("token", "");
            if (token == null || token.isEmpty()) throw new Exception("Token পাওয়া যায়নি। App খুলে আবার চেষ্টা করুন।");
            JSONArray parts = new JSONArray(partsJson);
            long total = 0;
            for (int i = 0; i < parts.length(); i++) total += parts.getJSONObject(i).optLong("size", 0);

            OutputStream out = openDownloadsStream(safeName,
                    (mime == null || mime.isEmpty()) ? "application/octet-stream" : mime);
            long done = 0;
            byte[] buf = new byte[64 * 1024];
            for (int i = 0; i < parts.length(); i++) {
                JSONObject part = parts.getJSONObject(i);
                String filePath = tgGetFilePath(token, part.getString("fileId"));
                URL url = new URL("https://api.telegram.org/file/bot" + token + "/" + filePath);
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(30000);
                conn.setReadTimeout(120000);
                try (InputStream in = conn.getInputStream()) {
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        out.write(buf, 0, n);
                        done += n;
                        int pct = total > 0 ? (int) (done * 100 / total) : 0;
                        notify(NOTIF_DOWNLOAD, downloadNotification(safeName, pct,
                                "Download হচ্ছে… Part " + (i + 1) + "/" + parts.length() + " • " + pct + "%"));
                    }
                } finally {
                    conn.disconnect();
                }
            }
            out.flush();
            out.close();
            finalNotification(safeName, "Download হয়ে গেছে ✓ Downloads folder-এ আছে।");
        } catch (Exception e) {
            finalNotification(safeName, "Download হয়নি: " + e.getMessage());
        } finally {
            downloadActive = false;
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIF_DOWNLOAD);
            maybeStop();
        }
    }

    private OutputStream openDownloadsStream(String name, String mime) throws Exception {
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues cv = new ContentValues();
            cv.put(MediaStore.Downloads.DISPLAY_NAME, name);
            cv.put(MediaStore.Downloads.MIME_TYPE, mime);
            cv.put(MediaStore.Downloads.RELATIVE_PATH,
                    Environment.DIRECTORY_DOWNLOADS + "/TelegramDrive");
            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
            if (uri == null) throw new Exception("Downloads folder-এ ফাইল বানানো যাচ্ছে না।");
            OutputStream out = getContentResolver().openOutputStream(uri);
            if (out == null) throw new Exception("Downloads folder-এ ফাইল বানানো যাচ্ছে না।");
            return out;
        }
        File dir = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "TelegramDrive");
        if (!dir.exists()) dir.mkdirs();
        return new FileOutputStream(new File(dir, name));
    }

    /* ---------- In-app update: download APK + system installer ---------- */

    /**
     * The APK is hosted as base64 TEXT (TelegramDrive.apk.b64) on GitHub
     * Pages, because the GitHub connector used to publish this project
     * can only push text files and cannot create releases/upload assets.
     * Decoding here is transparent to the user: tap Update, the APK
     * downloads with a progress notification, then Android's installer
     * opens and he taps Install once (silent update is impossible for
     * sideloaded apps — Android security).
     */
    private void downloadAppUpdate(String urlText, String versionName) {
        String title = "Telegram Drive" + (versionName != null && !versionName.isEmpty()
                ? " v" + versionName : "") + " update";
        try {
            URL url = new URL(urlText);
            if (!"https".equals(url.getProtocol())
                    || !url.getHost().endsWith(".github.io")) {
                throw new Exception("Update-এর ঠিকানা ঠিক নেই।");
            }
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(30000);
            conn.setReadTimeout(120000);
            conn.setRequestProperty("Cache-Control", "no-cache");
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new Exception("Update download হয়নি (HTTP " + code + ")।");
            }
            long total = conn.getContentLengthLong();
            File apk = UpdateFileProvider.updateApkFile(this);
            File dir = apk.getParentFile();
            if (dir != null && !dir.exists()) dir.mkdirs();
            boolean base64 = urlText.endsWith(".b64");
            long read = 0;
            int lastPct = -1;
            try (InputStream raw = conn.getInputStream();
                 InputStream in = base64
                         ? new android.util.Base64InputStream(raw, android.util.Base64.DEFAULT)
                         : raw;
                 FileOutputStream out = new FileOutputStream(apk)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    read += n;
                    // Base64 text is ~4/3 the APK size; progress is
                    // approximate but monotonic.
                    long denom = base64 && total > 0 ? total * 3 / 4 : total;
                    int pct = denom > 0 ? (int) Math.min(99, read * 100 / denom) : 0;
                    if (pct != lastPct) {
                        lastPct = pct;
                        notify(NOTIF_UPDATE, downloadNotification(title, pct,
                                "নতুন version download হচ্ছে… " + pct + "%"));
                    }
                }
            } finally {
                conn.disconnect();
            }
            // Sanity: an APK is a ZIP — must start with "PK".
            try (java.io.FileInputStream fis = new java.io.FileInputStream(apk)) {
                if (fis.read() != 'P' || fis.read() != 'K') {
                    throw new Exception("Download করা ফাইলটা ঠিক নেই। আবার চেষ্টা করুন।");
                }
            }
            notify(NOTIF_UPDATE, downloadNotification(title, 100,
                    "Download শেষ ✓ এখন Install চাপুন।"));
            launchInstaller(title);
        } catch (Exception e) {
            finalNotification(title, "Update হয়নি: " + e.getMessage()
                    + " Internet দেখে আবার Update চাপুন।");
        } finally {
            downloadActive = false;
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIF_UPDATE);
            maybeStop();
        }
    }

    private void launchInstaller(String title) {
        if (Build.VERSION.SDK_INT >= 26
                && !getPackageManager().canRequestPackageInstalls()) {
            // Permission not granted yet: send him to the exact settings
            // page; the downloaded APK stays in cache and tapping Update
            // again after allowing will go straight to Install.
            finalNotification(title,
                    "Install-এর অনুমতি লাগবে: Settings-এ Telegram Drive-এর "
                    + "\"Install unknown apps\" চালু করে আবার Update চাপুন।");
            try {
                Intent i = new Intent(
                        android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
            } catch (Exception ignored) { }
            return;
        }
        Intent install = new Intent(Intent.ACTION_VIEW);
        install.setDataAndType(UpdateFileProvider.updateApkUri(),
                "application/vnd.android.package-archive");
        install.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivity(install);
        } catch (Exception e) {
            // Fallback: notification tap opens the installer.
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
            Notification n = baseBuilder()
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle(title)
                    .setContentText("Download শেষ ✓ এখানে tap করে Install করুন।")
                    .setContentIntent(PendingIntent.getActivity(this, 7, install, flags))
                    .setOngoing(false)
                    .setProgress(0, 0, false)
                    .build();
            notify(NOTIF_UPDATE + 10, n);
        }
    }

    /** getFile with Telegram 429 retry_after handling. */
    private String tgGetFilePath(String token, String fileId) throws Exception {
        for (int attempt = 0; attempt < 10; attempt++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(
                    "https://api.telegram.org/bot" + token + "/getFile").openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setConnectTimeout(30000);
            conn.setReadTimeout(60000);
            conn.setDoOutput(true);
            byte[] body = ("{\"file_id\":\"" + fileId + "\"}").getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) { os.write(body); }
            int code = conn.getResponseCode();
            InputStream stream = code >= 200 && code < 300
                    ? conn.getInputStream() : conn.getErrorStream();
            StringBuilder sb = new StringBuilder();
            if (stream != null) {
                try (BufferedReader r = new BufferedReader(
                        new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                }
            }
            conn.disconnect();
            JSONObject data = new JSONObject(sb.toString());
            if (data.optBoolean("ok")) {
                return data.getJSONObject("result").getString("file_path");
            }
            JSONObject params = data.optJSONObject("parameters");
            int retryAfter = params != null ? params.optInt("retry_after", 0) : 0;
            if ((code == 429 || retryAfter > 0) && attempt < 9) {
                Thread.sleep(Math.min(retryAfter > 0 ? retryAfter : 10, 300) * 1000L);
                continue;
            }
            throw new Exception(data.optString("description", "Telegram error " + code));
        }
        throw new Exception("Telegram বারবার অপেক্ষা করতে বলছে। পরে আবার চেষ্টা করুন।");
    }
}
