package com.rydealot.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.PictureInPictureParams;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Rational;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.google.android.gms.auth.api.identity.GetPhoneNumberHintIntentRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.auth.api.signin.GoogleSignIn;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.auth.api.signin.GoogleSignInClient;
import com.google.android.gms.auth.api.signin.GoogleSignInOptions;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.tasks.Task;

import org.json.JSONObject;

public class MainActivity extends AppCompatActivity {

    private static final String APP_URL = "https://www.rydealot.com";
    private static final String GOOGLE_WEB_CLIENT_ID = "354179335584-5mtr4i9i53aie559el5tq38arevikacb.apps.googleusercontent.com";
    private static final int PERMISSION_REQUEST_CODE = 1001;
    private static final int FILE_CHOOSER_REQUEST_CODE = 2001;
    private static final int RC_GOOGLE_SIGN_IN = 3001;

    private GoogleSignInClient googleSignInClient;

    private WebView webView;
    private View splashOverlay;
    private ValueCallback<Uri[]> fileUploadCallback;
    private GeolocationPermissions.Callback pendingGeoCallback;
    private String pendingGeoOrigin;
    private PermissionRequest pendingMediaRequest;
    private long backPressedTime = 0;
    private volatile boolean isNavigationActive = false;

    private final ActivityResultLauncher<IntentSenderRequest> phoneHintLauncher =
        registerForActivityResult(
            new ActivityResultContracts.StartIntentSenderForResult(),
            result -> {
                try {
                    String phoneNumber = Identity.getSignInClient(MainActivity.this)
                            .getPhoneNumberFromIntent(result.getData());
                    if (phoneNumber != null && !phoneNumber.isEmpty() && webView != null) {
                        JSONObject obj = new JSONObject();
                        obj.put("phone", phoneNumber);
                        final String js = "if(window.handleNativePhoneHintResult){window.handleNativePhoneHintResult(" + obj.toString() + ");}";
                        webView.post(() -> webView.evaluateJavascript(js, null));
                    } else if (webView != null) {
                        webView.post(() -> webView.evaluateJavascript("if(window.handleNativePhoneHintFallback){window.handleNativePhoneHintFallback('empty');}", null));
                    }
                } catch (Exception e) {
                    if (webView != null) {
                        final String reason = (e instanceof ApiException)
                                ? String.valueOf(((ApiException) e).getStatusCode())
                                : "cancelled";
                        final String jsErr = "if(window.handleNativePhoneHintFallback){window.handleNativePhoneHintFallback(" + JSONObject.quote(reason) + ");}";
                        webView.post(() -> webView.evaluateJavascript(jsErr, null));
                    }
                }
            }
        );

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        webView = findViewById(R.id.webView);
        splashOverlay = findViewById(R.id.splashOverlay);

        setupNativeHardwareWebView();
        setupNativeBackNavigation();
        setupGoogleSignIn();

        // Load the live Rydealot web application
        if (savedInstanceState == null) {
            webView.loadUrl(APP_URL);
        } else {
            webView.restoreState(savedInstanceState);
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void setupNativeHardwareWebView() {
        // Enforce 60 FPS hardware acceleration for smooth vector maps
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setGeolocationEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        // Custom User-Agent tag so backend recognizes native app
        String defaultUa = settings.getUserAgentString();
        settings.setUserAgentString(defaultUa + " RydealotNative/1.5 (Android; NativeShell)");
        webView.addJavascriptInterface(new RydealotAndroidBridge(), "RydealotAndroid");

        // Native Navigation Router
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                return handleExternalUrls(url);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleExternalUrls(url);
            }

            private boolean handleExternalUrls(String url) {
                if (url == null) return false;

                // Strictly block external APK downloads inside Play Store shell
                String lower = url.toLowerCase(java.util.Locale.ROOT);
                if (lower.contains(".apk")) {
                    return true;
                }

                // Handle Android intent:// URIs safely (Razorpay / UPI deep links)
                if (lower.startsWith("intent://")) {
                    try {
                        Intent intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME);
                        if (intent.resolveActivity(getPackageManager()) != null) {
                            startActivity(intent);
                            return true;
                        }
                        String fallbackUrl = intent.getStringExtra("browser_fallback_url");
                        if (fallbackUrl != null && !fallbackUrl.toLowerCase(java.util.Locale.ROOT).contains(".apk")) {
                            webView.loadUrl(fallbackUrl);
                        }
                        return true;
                    } catch (Exception e) {
                        return true;
                    }
                }

                // Open external intents (WhatsApp, Phone Call, Maps, Mail, UPI apps) natively
                if (lower.startsWith("tel:") || lower.startsWith("mailto:") ||
                    lower.startsWith("sms:") || lower.startsWith("whatsapp:") ||
                    lower.startsWith("geo:") || lower.contains("wa.me/") ||
                    lower.startsWith("upi:") || lower.startsWith("tez:") ||
                    lower.startsWith("phonepe:") || lower.startsWith("paytmmp:") ||
                    lower.startsWith("bhim:")) {
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        startActivity(intent);
                        return true;
                    } catch (Exception e) {
                        return true;
                    }
                }

                // Internal Rydealot domains stay inside the native WebView
                return false;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                // Prevent a stale keep-screen-on flag when navigating to a different page
                setNativeKeepScreenOn(false);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                // Defense-in-depth: strip any external APK download cards & placeholder store links inside Play Store WebView
                view.evaluateJavascript(
                    "(function(){var els=document.querySelectorAll('#apk-download-card,.apk-download-container,.apk-download-btn,.supermaps-store-placeholder');for(var i=0;i<els.length;i++){els[i].remove();}})();",
                    null
                );
                dismissSplashOverlay();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
            }
        });

        // Native WebChromeClient: Automatic Camera & GPS Handshake
        webView.setWebChromeClient(new WebChromeClient() {
            // Geolocation permissions bridging
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                if (hasLocationPermission()) {
                    callback.invoke(origin, true, false);
                } else {
                    pendingGeoOrigin = origin;
                    pendingGeoCallback = callback;
                    ActivityCompat.requestPermissions(MainActivity.this,
                            new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION},
                            PERMISSION_REQUEST_CODE);
                }
            }

            // WebRTC Camera Access
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    for (String res : request.getResources()) {
                        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                            if (hasCameraPermission()) {
                                request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                            } else {
                                pendingMediaRequest = request;
                                ActivityCompat.requestPermissions(MainActivity.this,
                                        new String[]{Manifest.permission.CAMERA},
                                        PERMISSION_REQUEST_CODE);
                            }
                            return;
                        }
                    }
                }
                super.onPermissionRequest(request);
            }

            // File Chooser for Document or Photo Uploads
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (fileUploadCallback != null) {
                    fileUploadCallback.onReceiveValue(null);
                }
                fileUploadCallback = filePathCallback;

                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("image/*");
                try {
                    startActivityForResult(Intent.createChooser(intent, "Select Document or Photo"), FILE_CHOOSER_REQUEST_CODE);
                } catch (Exception e) {
                    fileUploadCallback = null;
                    return false;
                }
                return true;
            }
        });
    }

    private void dismissSplashOverlay() {
        if (splashOverlay != null) {
            splashOverlay.setClickable(false);
            splashOverlay.setFocusable(false);
            if (splashOverlay.getVisibility() == View.VISIBLE) {
                splashOverlay.animate()
                    .alpha(0f)
                    .setDuration(250)
                    .withEndAction(() -> {
                        splashOverlay.setVisibility(View.GONE);
                        if (splashOverlay.getParent() instanceof ViewGroup) {
                            ((ViewGroup) splashOverlay.getParent()).removeView(splashOverlay);
                        }
                    })
                    .start();
            }
        }
    }

    private void setupNativeBackNavigation() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    if (backPressedTime + 2000 > System.currentTimeMillis()) {
                        finish();
                    } else {
                        Toast.makeText(MainActivity.this, "Press back again to exit", Toast.LENGTH_SHORT).show();
                        backPressedTime = System.currentTimeMillis();
                    }
                }
            }
        });
    }

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasCameraPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == PERMISSION_REQUEST_CODE) {
            if (hasLocationPermission() && pendingGeoCallback != null && pendingGeoOrigin != null) {
                pendingGeoCallback.invoke(pendingGeoOrigin, true, false);
                pendingGeoCallback = null;
                pendingGeoOrigin = null;
            }
            if (hasCameraPermission() && pendingMediaRequest != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    pendingMediaRequest.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                    pendingMediaRequest = null;
                }
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_CHOOSER_REQUEST_CODE) {
            if (fileUploadCallback == null) return;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                Uri dataUri = data.getData();
                if (dataUri != null) {
                    results = new Uri[]{dataUri};
                }
            }
            fileUploadCallback.onReceiveValue(results);
            fileUploadCallback = null;
        } else if (requestCode == RC_GOOGLE_SIGN_IN) {
            Task<GoogleSignInAccount> task = GoogleSignIn.getSignedInAccountFromIntent(data);
            try {
                GoogleSignInAccount account = task.getResult(ApiException.class);
                if (account != null && webView != null) {
                    JSONObject obj = new JSONObject();
                    obj.put("idToken", account.getIdToken() != null ? account.getIdToken() : "");
                    obj.put("email", account.getEmail() != null ? account.getEmail() : "");
                    obj.put("name", account.getDisplayName() != null ? account.getDisplayName() : "");
                    obj.put("avatar", account.getPhotoUrl() != null ? account.getPhotoUrl().toString() : "");
                    final String js = "if(window.handleNativeGoogleResult){window.handleNativeGoogleResult(" + obj.toString() + ");}";
                    webView.post(() -> webView.evaluateJavascript(js, null));
                }
            } catch (ApiException e) {
                if (webView != null) {
                    final String jsErr = "if(window.handleNativeGoogleError){window.handleNativeGoogleError(" + e.getStatusCode() + ");}";
                    webView.post(() -> webView.evaluateJavascript(jsErr, null));
                }
            } catch (Exception ignored) {}
        }
    }

    private void setupGoogleSignIn() {
        GoogleSignInOptions gso = new GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
                .requestIdToken(GOOGLE_WEB_CLIENT_ID)
                .requestEmail()
                .build();
        googleSignInClient = GoogleSignIn.getClient(this, gso);
    }

    public class RydealotAndroidBridge {
        @JavascriptInterface
        public void startGoogleSignIn() {
            runOnUiThread(() -> {
                if (googleSignInClient == null) setupGoogleSignIn();
                googleSignInClient.signOut().addOnCompleteListener(MainActivity.this, t -> {
                    Intent signInIntent = googleSignInClient.getSignInIntent();
                    startActivityForResult(signInIntent, RC_GOOGLE_SIGN_IN);
                });
            });
        }

        @JavascriptInterface
        public void startPhoneNumberHint() {
            runOnUiThread(() -> {
                GetPhoneNumberHintIntentRequest request = GetPhoneNumberHintIntentRequest.builder().build();
                Identity.getSignInClient(MainActivity.this)
                    .getPhoneNumberHintIntent(request)
                    .addOnSuccessListener(pendingIntent -> {
                        try {
                            phoneHintLauncher.launch(
                                new IntentSenderRequest.Builder(pendingIntent.getIntentSender()).build()
                            );
                        } catch (Exception e) {
                            if (webView != null) {
                                webView.post(() -> webView.evaluateJavascript("if(window.handleNativePhoneHintFallback){window.handleNativePhoneHintFallback('launch_error');}", null));
                            }
                        }
                    })
                    .addOnFailureListener(e -> {
                        if (webView != null) {
                            webView.post(() -> webView.evaluateJavascript("if(window.handleNativePhoneHintFallback){window.handleNativePhoneHintFallback('unavailable');}", null));
                        }
                    });
            });
        }

        @JavascriptInterface
        public void setKeepScreenOn(boolean keepOn) {
            setNativeKeepScreenOn(keepOn);
        }

        @JavascriptInterface
        public void setNavigationActive(boolean active) {
            isNavigationActive = active;
            updatePipAutoEnter(active);
        }

        @JavascriptInterface
        public void enterPipMode() {
            runOnUiThread(() -> triggerNativePipMode());
        }
    }

    private void updatePipAutoEnter(boolean active) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                try {
                    PictureInPictureParams params = new PictureInPictureParams.Builder()
                        .setAspectRatio(new Rational(9, 14))
                        .setAutoEnterEnabled(active)
                        .build();
                    setPictureInPictureParams(params);
                } catch (Exception ignored) {}
            });
        }
    }

    private void triggerNativePipMode() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || isFinishing() || isDestroyed()) return;
        if (!getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return;
        try {
            PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder()
                .setAspectRatio(new Rational(9, 14));
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                builder.setAutoEnterEnabled(isNavigationActive);
            }
            enterPictureInPictureMode(builder.build());
        } catch (Exception ignored) {}
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (isNavigationActive) {
            triggerNativePipMode();
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        if (webView != null) {
            final String js = "try{if(document&&document.body){document.body.classList.toggle('pip-mode'," + isInPictureInPictureMode + ");}window.dispatchEvent(new CustomEvent('supermaps:pipchange',{detail:{active:" + isInPictureInPictureMode + "}}));}catch(e){}";
            webView.post(() -> webView.evaluateJavascript(js, null));
        }
    }

    private void setNativeKeepScreenOn(boolean keepOn) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            if (keepOn) {
                getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) webView.onPause();
    }

    @Override
    protected void onDestroy() {
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    protected void onSaveInstanceState(@NonNull Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }
}
