package tvrc.app

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * Thin WebView shell hosting the single-source TVRC web frontend (`TVRC-web/public/`,
 * bundled into `assets/web/` by Gradle). All backend execution runs in the existing Kotlin
 * foreground service (`PlaybackService`) and is exposed on `127.0.0.1` via [LocalWebServer].
 */
class MainActivity : Activity() {

    private lateinit var store: Store
    private lateinit var webView: WebView
    private var localServer: LocalWebServer? = null
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    private companion object {
        const val REQ_FILE_CHOOSER = 2001
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = Store(this)
        Ctl.store = store
        PlaybackService.ensureRunning(this)

        val server = LocalWebServer(applicationContext, assets, store)
        val port = server.start()
        localServer = server

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0B0D12"))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.userAgentString = settings.userAgentString + " TVRC-Android"

            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    view?.evaluateJavascript("window.__TVRC_ANDROID__ = true;", null)
                }

                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    if (uri.scheme == "http" && (uri.host == "127.0.0.1" || uri.host == "localhost")) return false
                    if (uri.scheme == "http" || uri.scheme == "https") {
                        runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
                    }
                    return true
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    callback: ValueCallback<Array<Uri>>?,
                    params: FileChooserParams?
                ): Boolean {
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = callback
                    val intent = params?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "text/*"
                    }
                    return runCatching {
                        startActivityForResult(intent, REQ_FILE_CHOOSER)
                        true
                    }.getOrElse {
                        fileChooserCallback = null
                        false
                    }
                }
            }
        }

        setContentView(webView)
        webView.loadUrl("http://127.0.0.1:$port/")
    }

    override fun onStart() {
        super.onStart()
        Ctl.activityVisible = true
    }

    override fun onStop() {
        Ctl.activityVisible = false
        super.onStop()
    }

    @Deprecated("Legacy activity result API used without AndroidX Fragment dependency")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_FILE_CHOOSER) {
            val cb = fileChooserCallback
            fileChooserCallback = null
            if (cb != null) {
                val uris = WebChromeClient.FileChooserParams.parseResult(resultCode, data)
                cb.onReceiveValue(uris)
            }
        }
    }

    @Deprecated("Matches existing Activity base class without OnBackPressedDispatcher")
    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    override fun onDestroy() {
        localServer?.stop()
        localServer = null
        if (::webView.isInitialized) webView.destroy()
        super.onDestroy()
    }
}
