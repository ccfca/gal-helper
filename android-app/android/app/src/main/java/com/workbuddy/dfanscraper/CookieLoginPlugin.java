package com.workbuddy.dfanscraper;

import android.content.Intent;
import android.net.Uri;
import android.webkit.CookieManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 登录 2dfan 并读取 Cookie 的原生插件。
 */
@CapacitorPlugin(name = "CookieLogin")
public class CookieLoginPlugin extends Plugin {

    /** 打开内置浏览器登录页；用户点「完成登录」后 resolve。 */
    @PluginMethod
    public void openLogin(PluginCall call) {
        String url = call.getString("url", "https://fan2d.top/");
        Intent intent = new Intent(getContext(), LoginActivity.class);
        intent.putExtra(LoginActivity.EXTRA_URL, url);
        startActivityForResult(call, intent, "loginDone");
    }

    @ActivityCallback
    private void loginDone(PluginCall call, androidx.activity.result.ActivityResult result) {
        JSObject ret = new JSObject();
        ret.put("done", true);
        call.resolve(ret);
    }

    /** 用系统浏览器打开外部网址（如 ggb.dlgal.com）。 */
    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url", "https://ggb.dlgal.com/");
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("打开浏览器失败", e);
        }
    }

    /** 读取 fan2d.top 下的完整 Cookie 字符串（含 HttpOnly）。 */
    @PluginMethod
    public void readCookie(PluginCall call) {
        try {
            String cookie = CookieManager.getInstance().getCookie("https://fan2d.top");
            JSObject ret = new JSObject();
            ret.put("cookie", cookie == null ? "" : cookie);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取 Cookie 失败", e);
        }
    }

    /** 清空 fan2d.top 的登录 Cookie。 */
    @PluginMethod
    public void clearCookie(PluginCall call) {
        try {
            CookieManager manager = CookieManager.getInstance();
            String cookie = manager.getCookie("https://fan2d.top");
            if (cookie != null) {
                for (String item : cookie.split(";")) {
                    String key = item.split("=", 2)[0].trim();
                    if (!key.isEmpty()) {
                        manager.setCookie("https://fan2d.top", key + "=; Expires=Wed, 31 Dec 2000 23:59:59 GMT; Path=/");
                    }
                }
            }
            manager.flush();
            call.resolve();
        } catch (Exception e) {
            call.reject("清空 Cookie 失败", e);
        }
    }
}
