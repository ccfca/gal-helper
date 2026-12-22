package com.workbuddy.dfanscraper;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * 自有图床插件：原生下载图片 + 原生 multipart 上传。
 *
 * 为什么下载也放到原生：CapacitorHttp 的 fetch 补丁未传 responseType，原生层默认
 * 按 TEXT 用字符串解码图片二进制，JS 拿到的 base64 是损坏的，导致上传后图床报错。
 * 这里下载与上传全部用原生 HttpURLConnection 按字节处理，与 PC 端 Node 等价。
 */
@CapacitorPlugin(name = "ImageBed")
public class ImageBedPlugin extends Plugin {

    private static final String UPLOAD_URL = "https://17324728.my-imgbed-bs8.pages.dev/upload";
    private static final String BED_HOST = "https://17324728.my-imgbed-bs8.pages.dev";
    private static final String AUTH = "Bearer imgbed_f4415a36e06fd880ea32174be9d583311c6703b871b0be9bc232ab124fca5b54";
    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

    /** 一步到位：原生下载图片再上传图床，返回图床链接。 */
    @PluginMethod
    public void downloadAndUpload(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("图片地址为空");
            return;
        }
        final String u = url;
        final String referer = call.getString("referer", "https://fan2d.top/");
        final String cookie = call.getString("cookie", "");

        new Thread(() -> {
            HttpURLConnection dc = null;
            try {
                // 1) 原生下载（按字节，不走 CapacitorHttp）
                dc = (HttpURLConnection) new URL(u).openConnection();
                dc.setRequestMethod("GET");
                dc.setConnectTimeout(15000);
                dc.setReadTimeout(20000);
                dc.setInstanceFollowRedirects(true);
                dc.setRequestProperty("User-Agent", UA);
                dc.setRequestProperty("Referer", referer == null || referer.isEmpty() ? "https://fan2d.top/" : referer);
                dc.setRequestProperty("Accept", "image/*,*/*;q=0.8");
                if (cookie != null && !cookie.isEmpty()) dc.setRequestProperty("Cookie", cookie);

                int ds = dc.getResponseCode();
                if (ds < 200 || ds >= 300) {
                    call.reject("图片下载 HTTP " + ds + " (" + host(u) + ")");
                    return;
                }
                String ct = dc.getHeaderField("Content-Type");
                String mime = (ct == null || ct.isEmpty()) ? "image/jpeg" : ct.split(";")[0].trim();
                byte[] img = readAllBytes(dc.getInputStream());
                dc.disconnect();
                dc = null;
                if (img.length == 0) {
                    call.reject("图片数据为空 (" + host(u) + ")");
                    return;
                }

                // 2) 原生 multipart 上传
                String result = uploadBytes(img, mime);
                JSObject ret = new JSObject();
                ret.put("url", result);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("下载上传失败: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            } finally {
                if (dc != null) dc.disconnect();
            }
        }).start();
    }

    /**
     * 原生下载图片并返回 base64 + mime，供列表缩略图使用。
     * 必须带 Referer，img.achost.top 拒绝无 Referer 的直链；同时绕开
     * CapacitorHttp 按文本解码二进制导致 base64 损坏的问题。
     */
    @PluginMethod
    public void downloadImage(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("图片地址为空");
            return;
        }
        final String u = url;
        final String referer = call.getString("referer", "https://fan2d.top/");
        final String cookie = call.getString("cookie", "");

        new Thread(() -> {
            HttpURLConnection dc = null;
            try {
                dc = (HttpURLConnection) new URL(u).openConnection();
                dc.setRequestMethod("GET");
                dc.setConnectTimeout(15000);
                dc.setReadTimeout(20000);
                dc.setInstanceFollowRedirects(true);
                dc.setRequestProperty("User-Agent", UA);
                dc.setRequestProperty("Referer", referer == null || referer.isEmpty() ? "https://fan2d.top/" : referer);
                dc.setRequestProperty("Accept", "image/*,*/*;q=0.8");
                if (cookie != null && !cookie.isEmpty()) dc.setRequestProperty("Cookie", cookie);

                int status = dc.getResponseCode();
                if (status < 200 || status >= 300) {
                    call.reject("图片下载 HTTP " + status + " (" + host(u) + ")");
                    return;
                }
                String ct = dc.getHeaderField("Content-Type");
                String mime = (ct == null || ct.isEmpty()) ? "image/jpeg" : ct.split(";")[0].trim();
                byte[] img = readAllBytes(dc.getInputStream());
                if (img.length == 0) {
                    call.reject("图片数据为空 (" + host(u) + ")");
                    return;
                }
                JSObject ret = new JSObject();
                ret.put("base64", android.util.Base64.encodeToString(img, android.util.Base64.NO_WRAP));
                ret.put("mime", mime);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("图片下载失败: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            } finally {
                if (dc != null) dc.disconnect();
            }
        }).start();
    }

    /** 兼容旧前端：已拿到 base64 时仅做原生上传。 */
    @PluginMethod
    public void uploadImage(PluginCall call) {
        String base64 = call.getString("base64");
        String mime = call.getString("mime", "image/jpeg");
        if (base64 == null || base64.isEmpty()) {
            call.reject("图片数据为空");
            return;
        }
        final String data = base64;
        final String type = mime;
        new Thread(() -> {
            try {
                byte[] img = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
                String url = uploadBytes(img, type);
                JSObject ret = new JSObject();
                ret.put("url", url);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("上传失败: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            }
        }).start();
    }

    /** 标准 multipart 上传，返回完整可访问的图片 URL。 */
    private static String uploadBytes(byte[] img, String type) throws Exception {
        String mime = (type == null || type.isEmpty()) ? "image/jpeg" : type;
        String boundary = "----2dfanBoundary" + UUID.randomUUID().toString().replace("-", "");

        ByteArrayOutputStream body = new ByteArrayOutputStream();
        write(body, ("--" + boundary + "\r\n").getBytes(StandardCharsets.UTF_8));
        String ext = mime.contains("png") ? ".png" : (mime.contains("gif") ? ".gif" : ".jpg");
        String disp = "Content-Disposition: form-data; name=\"file\"; filename=\"upload" + ext + "\"\r\n";
        write(body, disp.getBytes(StandardCharsets.UTF_8));
        write(body, ("Content-Type: " + mime + "\r\n").getBytes(StandardCharsets.UTF_8));
        write(body, "\r\n".getBytes(StandardCharsets.UTF_8));
        write(body, img);
        write(body, "\r\n".getBytes(StandardCharsets.UTF_8));
        write(body, ("--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
        byte[] payload = body.toByteArray();

        HttpURLConnection conn = (HttpURLConnection) new URL(UPLOAD_URL).openConnection();
        try {
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setRequestProperty("Authorization", AUTH);
            conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
            conn.setRequestProperty("User-Agent", UA);
            conn.setFixedLengthStreamingMode(payload.length);

            try (OutputStream os = conn.getOutputStream()) {
                os.write(payload);
                os.flush();
            }

            int status = conn.getResponseCode();
            InputStream in = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
            String resp = readAll(in);
            if (status < 200 || status >= 300) {
                throw new Exception("图床 HTTP " + status + ": " + trim(resp));
            }
            String src = parseSrc(resp);
            if (src == null || src.isEmpty()) {
                throw new Exception("图床返回中无 src: " + trim(resp));
            }
            return src.startsWith("http") ? src : BED_HOST + src;
        } finally {
            conn.disconnect();
        }
    }

    private static void write(ByteArrayOutputStream out, byte[] b) {
        out.write(b, 0, b.length);
    }

    private static byte[] readAllBytes(InputStream in) throws Exception {
        if (in == null) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        in.close();
        return out.toByteArray();
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        return new String(readAllBytes(in), StandardCharsets.UTF_8);
    }

    private static String host(String url) {
        try { return new URL(url).getHost(); } catch (Exception e) { return "未知域名"; }
    }

    /** 从 [{"src":"/file/xxx.png"}] 中提取 src。 */
    private static String parseSrc(String json) {
        if (json == null) return null;
        int i = json.indexOf("\"src\"");
        if (i < 0) return null;
        int colon = json.indexOf(':', i + 5);
        if (colon < 0) return null;
        int q1 = json.indexOf('"', colon + 1);
        if (q1 < 0) return null;
        int q2 = json.indexOf('"', q1 + 1);
        if (q2 < 0) return null;
        return json.substring(q1 + 1, q2);
    }

    private static String trim(String s) {
        if (s == null) return "";
        return s.length() > 200 ? s.substring(0, 200) : s;
    }
}
