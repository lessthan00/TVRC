package tvrc.app

import android.content.Intent
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class MainActivityTest {

    private fun fakeRequest(url: String): WebResourceRequest = object : WebResourceRequest {
        override fun getUrl(): Uri = Uri.parse(url)
        override fun isForMainFrame(): Boolean = true
        override fun isRedirect(): Boolean = false
        override fun hasGesture(): Boolean = true
        override fun getMethod(): String = "GET"
        override fun getRequestHeaders(): Map<String, String> = emptyMap()
    }

    @Test
    fun launchesWebViewLocalhostDelegatesExternalLinksAndStopsServerOnDestroy() {
        val controller = Robolectric.buildActivity(MainActivity::class.java).setup()
        val activity = controller.get()
        val field = MainActivity::class.java.getDeclaredField("webView")
        field.isAccessible = true
        val webView = field.get(activity) as WebView
        assertNotNull(webView)
        assertTrue(webView.settings.javaScriptEnabled)
        assertFalse(webView.settings.allowFileAccess)
        assertFalse(webView.settings.allowContentAccess)

        val serverField = MainActivity::class.java.getDeclaredField("localServer")
        serverField.isAccessible = true
        val localServer = serverField.get(activity) as? LocalWebServer
        assertNotNull(localServer)
        val localPort = localServer!!.port
        assertTrue(localPort > 0)

        val client = webView.webViewClient
        assertFalse(client.shouldOverrideUrlLoading(webView, fakeRequest("http://127.0.0.1:$localPort/#playing")))
        assertFalse(client.shouldOverrideUrlLoading(webView, fakeRequest("http://localhost:$localPort/")))

        // External link must be intercepted and forwarded via ACTION_VIEW Intent
        assertTrue(client.shouldOverrideUrlLoading(webView, fakeRequest("https://live.bilibili.com/21452505")))
        val nextIntent = shadowOf(activity).nextStartedActivity
        assertNotNull(nextIntent)
        assertEquals(Intent.ACTION_VIEW, nextIntent.action)
        assertEquals("https://live.bilibili.com/21452505", nextIntent.dataString)

        // Destroy stops LocalWebServer cleanly
        controller.pause().stop().destroy()
        assertEquals(null, serverField.get(activity))
    }
}
