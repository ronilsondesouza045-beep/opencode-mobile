/* OpenCode Mobile — Android WebView shell with native HTTP streaming bridge and in-app APK updater. */
package com.lunar.opencodemobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {
    private static final String TAG = "OCM";
    private static final String START_URL = "file:///android_asset/www/index.html";

    private WebView webView;
    private final Handler main_handler = new Handler(Looper.getMainLooper());
    private final ExecutorService pool = Executors.newCachedThreadPool();

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#0d1117"));
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setTextZoom(100);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.addJavascriptInterface(new NativeBridge(), "Native");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                Log.d(TAG, "console: " + message.message() + " (" + message.sourceId() + ":" + message.lineNumber() + ")");
                return true;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                if ("file".equals(uri.getScheme())) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception e) {
                    Log.w(TAG, "link open failed: " + e.getMessage());
                }
                return true;
            }
        });

        setContentView(webView);

        /* targetSdk 35 forces edge-to-edge: inset the WebView ourselves (status bar, nav bar, cutout, keyboard). */
        final android.widget.FrameLayout root = new android.widget.FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0d1117"));
        if (webView.getParent() != null) ((android.view.ViewGroup) webView.getParent()).removeView(webView);
        root.addView(webView, new android.widget.FrameLayout.LayoutParams(
            android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
                @Override
                public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                    android.graphics.Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                    Log.d(TAG, "insets top=" + bars.top + " bottom=" + bars.bottom + " ime=" + ime.bottom);
                    v.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
                    return insets;
                }
            });
        }

        webView.loadUrl(START_URL);
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.removeJavascriptInterface("Native");
            webView.destroy();
            webView = null;
        }
        pool.shutdownNow();
        super.onDestroy();
    }

    private void evalJs(final String script) {
        main_handler.post(new Runnable() {
            @Override
            public void run() {
                if (webView != null) webView.evaluateJavascript(script, null);
            }
        });
    }

    private void emitUpdateProgress(final String phase, final String info) {
        evalJs("window.__updateProgress && window.__updateProgress(" + JSONObject.quote(phase) + "," + JSONObject.quote(info == null ? "" : info) + ")");
    }

    private void emitUpdateDone(final boolean ok, final String message) {
        evalJs("window.__updateDone && window.__updateDone(" + (ok ? "'true'" : "'false'") + "," + JSONObject.quote(message == null ? "" : message) + ")");
    }

    private String app_version() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return info.versionName == null ? "1.0.0" : info.versionName;
        } catch (Exception e) {
            return "1.0.0";
        }
    }

    private final class NativeBridge {
        @JavascriptInterface
        public String getVersion() {
            return app_version();
        }

        @JavascriptInterface
        public void http(final int id, final String method, final String url, final String headers_json, final String body) {
            pool.execute(new Runnable() {
                @Override
                public void run() {
                    HttpURLConnection conn = null;
                    try {
                        URL target = new URL(url);
                        conn = (HttpURLConnection) target.openConnection();
                        conn.setRequestMethod(method == null ? "GET" : method);
                        conn.setConnectTimeout(30000);
                        conn.setReadTimeout(600000);
                        conn.setInstanceFollowRedirects(true);
                        conn.setUseCaches(false);

                        if (headers_json != null && !headers_json.trim().isEmpty()) {
                            JSONObject headers = new JSONObject(headers_json);
                            Iterator<String> keys = headers.keys();
                            while (keys.hasNext()) {
                                String key = keys.next();
                                conn.setRequestProperty(key, headers.optString(key));
                            }
                        }

                        boolean sends_body = body != null && !"GET".equalsIgnoreCase(method) && !"HEAD".equalsIgnoreCase(method);
                        if (sends_body) {
                            byte[] payload = body.getBytes(StandardCharsets.UTF_8);
                            conn.setDoOutput(true);
                            conn.setFixedLengthStreamingMode(payload.length);
                            OutputStream os = conn.getOutputStream();
                            try {
                                os.write(payload);
                                os.flush();
                            } finally {
                                os.close();
                            }
                        }

                        int status = conn.getResponseCode();
                        InputStream stream = (status >= 400) ? conn.getErrorStream() : conn.getInputStream();
                        if (stream != null) {
                            BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8));
                            try {
                                String line;
                                while ((line = reader.readLine()) != null) {
                                    final String chunk = line;
                                    evalJs("window.__nativeHttpChunk && window.__nativeHttpChunk(" + id + "," + JSONObject.quote(chunk) + ")");
                                }
                            } finally {
                                reader.close();
                            }
                        }

                        final int final_status = status;
                        main_handler.post(new Runnable() {
                            @Override
                            public void run() {
                                if (webView != null) {
                                    webView.evaluateJavascript("window.__nativeHttpDone && window.__nativeHttpDone(" + id + "," + final_status + ",null)", null);
                                }
                            }
                        });
                    } catch (Exception e) {
                        final String message = (e.getMessage() == null) ? e.toString() : e.getMessage();
                        main_handler.post(new Runnable() {
                            @Override
                            public void run() {
                                if (webView != null) {
                                    webView.evaluateJavascript("window.__nativeHttpDone && window.__nativeHttpDone(" + id + ",0," + JSONObject.quote(message) + ")", null);
                                }
                            }
                        });
                    } finally {
                        if (conn != null) conn.disconnect();
                    }
                }
            });
        }

        @JavascriptInterface
        public void installUpdate(final String url) {
            pool.execute(new Runnable() {
                @Override
                public void run() {
                    HttpURLConnection conn = null;
                    try {
                        java.io.File target = new java.io.File(getCacheDir(), "update.apk");
                        if (target.exists() && !target.delete()) {
                            Log.w(TAG, "could not delete old update.apk");
                        }

                        conn = (HttpURLConnection) new URL(url).openConnection();
                        conn.setConnectTimeout(30000);
                        conn.setReadTimeout(300000);
                        conn.setInstanceFollowRedirects(true);
                        conn.connect();

                        int status = conn.getResponseCode();
                        if (status < 200 || status >= 300) {
                            throw new java.io.IOException("HTTP " + status);
                        }
                        long total = conn.getContentLengthLong();

                        InputStream in = conn.getInputStream();
                        java.io.FileOutputStream out = new java.io.FileOutputStream(target);
                        long read = 0;
                        long last_reported = 0;
                        try {
                            byte[] buffer = new byte[16384];
                            int count;
                            while ((count = in.read(buffer)) > 0) {
                                out.write(buffer, 0, count);
                                read += count;
                                if (read - last_reported >= 131072) {
                                    last_reported = read;
                                    String label = (total > 0 ? Math.min(100, (int) (read * 100 / total)) + "% · " : "") + (read / 1024) + " KB";
                                    emitUpdateProgress("downloading", label);
                                }
                            }
                        } finally {
                            try { in.close(); } catch (Exception ignored) {}
                            try { out.close(); } catch (Exception ignored) {}
                        }

                        Log.i(TAG, "update downloaded: " + read + " bytes");
                        emitUpdateProgress("installing", "");

                        main_handler.post(new Runnable() {
                            @Override
                            public void run() {
                                open_installer(new java.io.File(getCacheDir(), "update.apk"));
                            }
                        });
                    } catch (Exception e) {
                        final String message = (e.getMessage() == null) ? e.toString() : e.getMessage();
                        emitUpdateDone(false, "Falha no download: " + message);
                    } finally {
                        if (conn != null) conn.disconnect();
                    }
                }
            });
        }
    }

    private void open_installer(java.io.File apk) {
        try {
            if (!getPackageManager().canRequestPackageInstalls()) {
                emitUpdateDone(false, "Permita instalar apps desconhecidos para o OpenCode Mobile e tente atualizar de novo.");
                Intent settings_intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName()));
                settings_intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(settings_intent);
                return;
            }
            Uri apk_uri = ApkProvider.uri_for_file(this, apk);
            Intent install = new Intent(Intent.ACTION_VIEW);
            install.setDataAndType(apk_uri, "application/vnd.android.package-archive");
            install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(install);
            emitUpdateDone(true, "Instalador aberto — confirme a atualização.");
        } catch (Exception e) {
            emitUpdateDone(false, "Não foi possível abrir o instalador: " + e.getMessage());
        }
    }
}
