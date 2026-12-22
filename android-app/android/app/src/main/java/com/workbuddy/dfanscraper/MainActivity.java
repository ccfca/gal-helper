package com.workbuddy.dfanscraper;

import android.os.Bundle;
import android.webkit.JavascriptInterface;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CookieLoginPlugin.class);
        registerPlugin(ImageBedPlugin.class);
        super.onCreate(savedInstanceState);

        // 供前端在页面栈为空时主动退出（回到桌面）
        if (bridge != null && bridge.getWebView() != null) {
            bridge.getWebView().addJavascriptInterface(new JsBridge(), "DFBridge");
        }

        // 接管系统返回手势 / 返回键：先交给前端页面栈，不直接结束 Activity。
        // 底部上滑的 Home 手势不经过这里，仍由系统处理返回桌面。
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (bridge != null && bridge.getWebView() != null) {
                    bridge.getWebView().evaluateJavascript(
                        "if (window.__dfBack) { window.__dfBack(); }", null);
                } else {
                    finish();
                }
            }
        });
    }

    public class JsBridge {
        @JavascriptInterface
        public void exitApp() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    finish();
                }
            });
        }
    }
}
