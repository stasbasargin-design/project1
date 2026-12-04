package ru.eazia.imax;

import java.io.*;
import java.net.*;
import java.util.Arrays;
import java.util.Base64;

public class AttachmentTransferTest {
    private static final String ticket = "0123456789abcdef0123456789abcdef0123456789abcdef";
    private static final String path = "/api/media/download/" + ticket;
    interface Action { void run() throws Exception; }
    static void rejected(Action action) throws Exception {
        try { action.run(); throw new AssertionError("Invalid input accepted"); }
        catch (IOException expected) {}
    }

    static class Response extends HttpURLConnection {
        final byte[] body;
        long length;
        int status = 200;
        boolean closed;
        Response(byte[] bytes) throws Exception {
            super(new URL("https://i-max.eazia.ru" + path));
            body = bytes;
            length = bytes.length;
        }
        public int getResponseCode() { return status; }
        public long getContentLengthLong() { return length; }
        public InputStream getInputStream() { return new ByteArrayInputStream(body); }
        public void connect() {}
        public boolean usingProxy() { return false; }
        public void disconnect() { closed = true; }
    }

    public static void main(String[] args) throws Exception {
        for (String origin : new String[]{"https://i-max.eazia.ru", "https://max-test.ea-itus.ru", "https://ea-itus.ru/p/max-service"}) {
            for (String contour : new String[]{"", "/contours/production"}) {
                String url = origin + contour + path;
                assert AttachmentTransfer.ticketUrl(url).toString().equals(url);
            }
        }
        String origin = "https://i-max.eazia.ru";
        for (String bad : new String[]{"http://i-max.eazia.ru"+path, "https://s3.twcstorage.ru"+path,
            "https://ea-itus.ru"+path, origin+".example"+path, "https://user@i-max.eazia.ru"+path,
            origin+":123"+path, origin+path+"?", origin+path+"#x", origin+path+"0",
            origin+"/a/.."+path, origin+path.replace("/media/", "/%6dedia/"), origin+"/api/media/config"})
            rejected(() -> AttachmentTransfer.ticketUrl(bad));

        assert AttachmentTransfer.fileName("../x\\Фото 1.jpg").equals("Фото 1.jpg");
        assert !AttachmentTransfer.fileName("doc\u202egpj.pdf").contains("\u202e");
        assert !AttachmentTransfer.fileName("..").startsWith(".");
        String longName = AttachmentTransfer.fileName("📄".repeat(90) + ".pdf");
        assert longName.endsWith(".pdf") && longName.getBytes("UTF-8").length <= 240;
        byte[] bytes = new byte[150011];
        for (int i=0; i<bytes.length; i++) bytes[i] = (byte)i;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        AttachmentTransfer.writeBase64(Base64.getMimeEncoder().encodeToString(bytes), out, Base64.getDecoder()::decode);
        assert Arrays.equals(out.toByteArray(), bytes);
        for (String bad : new String[]{"", "YmE", "AA=b", "A===", "AQ==AA==", "AA$="})
            rejected(() -> AttachmentTransfer.writeBase64(bad, out, Base64.getDecoder()::decode));
        Response ok = new Response(bytes);
        out.reset();
        AttachmentTransfer.download(ok, out);
        assert Arrays.equals(out.toByteArray(), bytes) && ok.closed && !ok.getInstanceFollowRedirects();
        for (int status : new int[]{206, 302, 401, 404}) {
            Response error = new Response(bytes);
            error.status = status;
            out.reset();
            rejected(() -> AttachmentTransfer.download(error, out));
            assert error.closed && out.size() == 0;
        }
        for (long size : new long[]{-1, 0, bytes.length-1, bytes.length+1}) {
            Response partial = new Response(bytes);
            partial.length = size;
            rejected(() -> AttachmentTransfer.download(partial, out));
            assert partial.closed;
        }
        System.out.println("Native attachment transfer passed ticket, filename, streaming, Base64, HTTP and truncation checks.");
    }
}
