package com.mojahid.telegramdrive;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Minimal FileProvider equivalent (no AndroidX in this no-Gradle build):
 * serves exactly one file — the downloaded update APK in the app cache —
 * to the system package installer via a content:// URI with a temporary
 * read grant. Nothing else is exposed.
 */
public class UpdateFileProvider extends ContentProvider {
    public static final String AUTHORITY = "com.mojahid.telegramdrive.updateprovider";
    public static final String APK_NAME = "TelegramDrive.apk";

    public static File updateApkFile(android.content.Context ctx) {
        File dir = new File(ctx.getCacheDir(), "updates");
        return new File(dir, APK_NAME);
    }

    public static Uri updateApkUri() {
        return Uri.parse("content://" + AUTHORITY + "/" + APK_NAME);
    }

    @Override
    public boolean onCreate() { return true; }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = updateApkFile(getContext());
        if (!f.exists()) throw new FileNotFoundException("Update APK not downloaded yet");
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        return "application/vnd.android.package-archive";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection,
                        String[] selectionArgs, String sortOrder) { return null; }

    @Override
    public Uri insert(Uri uri, ContentValues values) { return null; }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) { return 0; }

    @Override
    public int update(Uri uri, ContentValues values, String selection,
                      String[] selectionArgs) { return 0; }
}
