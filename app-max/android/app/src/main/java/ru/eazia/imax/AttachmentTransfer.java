package ru.eazia.imax;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

final class AttachmentTransfer {
    // These are the scoped bearer tickets returned by MediaDownloads.prepare().
    // S3 part URLs are for uploads and are never attachment download sources.
    private static final Pattern TICKET = Pattern.compile(
        "https://(?:i-max\\.eazia\\.ru|max-test\\.ea-itus\\.ru|ea-itus\\.ru/p/max-service)" +
        "/(?:contours/production/)?api/media/download/[a-f0-9]{48}");

    static URL ticketUrl(String value) throws IOException {
        if (value == null || !TICKET.matcher(value).matches()) throw new IOException("Invalid attachment ticket");
        return new URL(value);
    }

    static String fileName(String value) {
        String leaf = value == null ? "" : value.substring(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1);
        leaf = leaf.replaceAll("[\\p{Cc}\\p{Cf}<>:\"|?*]", "_").trim().replaceAll("^[. ]+|[. ]+$", "");
        if (leaf.isEmpty()) return "attachment";
        int dot = leaf.lastIndexOf('.');
        String ext = dot > 0 && leaf.substring(dot).matches("\\.[a-zA-Z0-9]{1,16}") ? leaf.substring(dot) : "";
        String stem = leaf.substring(0, leaf.length() - ext.length());
        int budget = 240 - ext.length(), end = 0;
        while (end < stem.length()) {
            int next = end + Character.charCount(stem.codePointAt(end));
            budget -= stem.substring(end, next).getBytes(StandardCharsets.UTF_8).length;
            if (budget < 0) break;
            end = next;
        }
        return stem.substring(0, end) + ext;
    }

    static void copy(InputStream input, OutputStream output, long expected) throws IOException {
        if (expected <= 0) throw new IOException("Missing attachment length");
        byte[] buffer = new byte[64 * 1024];
        long remaining = expected;
        int count;
        while ((count = input.read(buffer)) != -1) {
            if (count > remaining) throw new IOException("Incorrect attachment length");
            output.write(buffer, 0, count);
            remaining -= count;
        }
        if (remaining != 0) throw new IOException("Incomplete attachment");
    }

    static void download(HttpURLConnection connection, OutputStream output) throws IOException {
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(60000);
            connection.setRequestProperty("Accept-Encoding", "identity");
            if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) throw new IOException("Cannot download attachment");
            try (InputStream input = connection.getInputStream()) {
                copy(input, output, connection.getContentLengthLong());
            }
        } finally {
            connection.disconnect();
        }
    }

    interface Decoder { byte[] decode(String block); }

    // Legacy 1C wraps Base64 at 76 characters. The bridge already holds the
    // encoded string; decode complete quanta without a second file-sized array.
    static void writeBase64(String encoded, OutputStream output, Decoder decoder) throws IOException {
        final int blockSize = 16 * 1024;
        StringBuilder block = new StringBuilder(blockSize);
        int symbols = 0, padding = 0;
        for (int i = 0; i < encoded.length(); i++) {
            char c = encoded.charAt(i);
            if (c == '\r' || c == '\n') continue;
            if (c == '=') {
                if (++padding > 2 || symbols % 4 < 2) throw new IOException("Invalid attachment encoding");
            } else if (padding != 0 || !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' ||
                c >= '0' && c <= '9' || c == '+' || c == '/')) {
                throw new IOException("Invalid attachment encoding");
            }
            symbols++;
            block.append(c);
            if (block.length() == blockSize) {
                output.write(decoder.decode(block.toString()));
                block.setLength(0);
            }
        }
        if (symbols == 0 || symbols % 4 != 0) throw new IOException("Incomplete attachment encoding");
        if (block.length() > 0) output.write(decoder.decode(block.toString()));
    }

    private AttachmentTransfer() {}
}
