package ru.eazia.imax;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "AttachmentSave")
public class AttachmentSavePlugin extends Plugin {
    private final AtomicBoolean saving = new AtomicBoolean();

    @PluginMethod
    public void save(PluginCall call) {
        if (!saving.compareAndSet(false, true)) {
            call.reject("Дождитесь сохранения файла", "SAVE_BUSY");
            return;
        }
        String fileName = AttachmentTransfer.fileName(call.getString("fileName"));
        String mime = call.getString("mimeType", "");
        String mimeType = mime.matches("[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+") ? mime : "application/octet-stream";
        new Thread(() -> {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    saveInDownloads(call, fileName, mimeType);
                    complete(call);
                } else {
                    prepareDocument(call, fileName, mimeType);
                }
            } catch (Exception error) {
                fail(call);
            }
        }, "I-MAX attachment save").start();
    }

    private void writeSource(PluginCall call, OutputStream output) throws IOException {
        String url = call.getString("url"), base64 = call.getString("base64");
        if ((url == null) == (base64 == null)) throw new IOException("Expected one attachment source");
        if (url != null) {
            HttpURLConnection connection = (HttpURLConnection) AttachmentTransfer.ticketUrl(url).openConnection();
            AttachmentTransfer.download(connection, output);
        } else {
            AttachmentTransfer.writeBase64(base64, output, block -> Base64.decode(block, Base64.NO_WRAP));
        }
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.Q)
    private void saveInDownloads(PluginCall call, String name, String mime) throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        ContentValues metadata = new ContentValues();
        metadata.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        metadata.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        metadata.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        metadata.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri entry = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, metadata);
        if (entry == null) throw new IOException("Cannot create download");
        boolean published = false;
        try {
            try (OutputStream output = openOutput(resolver, entry)) {
                writeSource(call, output);
            }
            metadata.clear();
            metadata.put(MediaStore.MediaColumns.IS_PENDING, 0);
            if (resolver.update(entry, metadata, null, null) != 1) throw new IOException("Cannot publish download");
            published = true;
        } finally {
            if (!published) resolver.delete(entry, null, null);
        }
    }

    private static OutputStream openOutput(ContentResolver resolver, Uri entry) throws IOException {
        OutputStream output = resolver.openOutputStream(entry, "wt");
        if (output == null) throw new IOException("Cannot open destination");
        return output;
    }

    // Stage before showing the pre-Android 10 picker. The OS may recreate our
    // activity while the picker is open. Persist only the private cache basename
    // in the activity result state, never the source ticket or inline contents.
    private void prepareDocument(PluginCall call, String name, String mime) throws IOException {
        File directory = new File(getContext().getCacheDir(), "attachment-exports");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("Cannot prepare export");
        File[] abandoned = directory.listFiles();
        long cutoff = System.currentTimeMillis() - 24 * 60 * 60 * 1000L;
        if (abandoned != null) {
            for (File file : abandoned) if (file.lastModified() < cutoff) file.delete();
        }
        File stage = File.createTempFile("export-", ".part", directory);
        try {
            try (FileOutputStream output = new FileOutputStream(stage)) {
                writeSource(call, output);
            }
            call.getData().remove("url");
            call.getData().remove("base64");
            call.getData().put("stage", stage.getName());
            Intent picker = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(mime)
                .putExtra(Intent.EXTRA_TITLE, name);
            getActivity().runOnUiThread(() -> {
                try {
                    startActivityForResult(call, picker, "documentChosen");
                } catch (RuntimeException error) {
                    stage.delete();
                    fail(call);
                }
            });
        } catch (IOException | RuntimeException error) {
            stage.delete();
            throw error;
        }
    }

    @ActivityCallback
    private void documentChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        String name = call.getString("stage", "");
        if (!name.matches("export-[A-Za-z0-9-]+\\.part")) {
            fail(call);
            return;
        }
        File stage = new File(new File(getContext().getCacheDir(), "attachment-exports"), name);
        if (result.getResultCode() != Activity.RESULT_OK) {
            stage.delete();
            saving.set(false);
            call.reject("Сохранение отменено", "SAVE_CANCELLED");
            return;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || !DocumentsContract.isDocumentUri(getContext(), uri)) {
            stage.delete();
            fail(call);
            return;
        }
        saving.set(true);
        new Thread(() -> {
            ContentResolver resolver = getContext().getContentResolver();
            try {
                try (FileInputStream input = new FileInputStream(stage); OutputStream output = openOutput(resolver, uri)) {
                    AttachmentTransfer.copy(input, output, stage.length());
                }
                complete(call);
            } catch (Exception error) {
                try {
                    DocumentsContract.deleteDocument(resolver, uri);
                } catch (Exception ignored) {
                    // Some document providers do not support deleting a failed write.
                }
                fail(call);
            } finally {
                stage.delete();
            }
        }, "I-MAX document export").start();
    }

    private void complete(PluginCall call) {
        saving.set(false);
        call.resolve();
    }

    private void fail(PluginCall call) {
        saving.set(false);
        call.reject("Не удалось сохранить файл. Проверьте подключение и свободное место.", "SAVE_FAILED");
    }
}
