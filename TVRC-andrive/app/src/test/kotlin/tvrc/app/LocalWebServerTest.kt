package tvrc.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.Socket
import java.net.URL
import java.nio.charset.StandardCharsets

/**
 * Strict contract tests for LocalWebServer compared against TVRC-web's API & UX contracts.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class LocalWebServerTest {

    private lateinit var store: Store
    private lateinit var server: LocalWebServer
    private var port: Int = 0

    @Before
    fun setUp() {
        val ctx = RuntimeEnvironment.getApplication()
        store = Store(ctx)
        Ctl.store = store
        server = LocalWebServer(ctx, ctx.assets, store)
        port = server.start()
    }

    @After
    fun tearDown() {
        server.stop()
        Ctl.onUserStopped()
    }

    private fun req(
        method: String,
        path: String,
        body: String? = null,
        contentType: String = "application/json"
    ): Triple<Int, String, Map<String, List<String>>> {
        val bodyBytes = body?.toByteArray(StandardCharsets.UTF_8) ?: ByteArray(0)
        Socket("127.0.0.1", port).use { sock ->
            sock.soTimeout = 5_000
            val out = sock.getOutputStream()
            val reqHead = buildString {
                append("$method $path HTTP/1.1\r\n")
                append("Host: 127.0.0.1:$port\r\n")
                append("Connection: close\r\n")
                if (body != null) {
                    append("Content-Type: $contentType\r\n")
                    append("Content-Length: ${bodyBytes.size}\r\n")
                }
                append("\r\n")
            }
            out.write(reqHead.toByteArray(StandardCharsets.UTF_8))
            if (bodyBytes.isNotEmpty()) out.write(bodyBytes)
            out.flush()

            val raw = sock.getInputStream().readBytes()
            val sep = "\r\n\r\n".toByteArray(StandardCharsets.ISO_8859_1)
            var idx = -1
            for (i in 0..(raw.size - sep.size)) {
                if (raw[i] == sep[0] && raw[i + 1] == sep[1] && raw[i + 2] == sep[2] && raw[i + 3] == sep[3]) {
                    idx = i
                    break
                }
            }
            val headText = if (idx >= 0) String(raw, 0, idx, StandardCharsets.ISO_8859_1) else ""
            val payload = if (idx >= 0) String(raw, idx + 4, raw.size - idx - 4, StandardCharsets.UTF_8) else ""
            val lines = headText.split("\r\n")
            val statusCode = lines.firstOrNull()?.split(' ')?.getOrNull(1)?.toIntOrNull() ?: 0
            val headers = mutableMapOf<String, MutableList<String>>()
            for (line in lines.drop(1)) {
                val c = line.indexOf(':')
                if (c > 0) {
                    val k = line.substring(0, c).trim().lowercase()
                    val v = line.substring(c + 1).trim()
                    headers.getOrPut(k) { mutableListOf() }.add(v)
                }
            }
            return Triple(statusCode, payload, headers)
        }
    }

    @Test
    fun servesStaticAssetsMimeTypesBlocksTraversalAndFallsBackToSpa() {
        val (idxCode, idxBody, idxHdrs) = req("GET", "/")
        assertEquals(200, idxCode)
        assertTrue(idxBody.contains("TVRC"))
        assertTrue(idxHdrs["content-type"]?.firstOrNull().orEmpty().contains("text/html"))

        val (mfCode, mfBody, mfHdrs) = req("GET", "/manifest.json")
        assertEquals(200, mfCode)
        assertTrue(mfBody.contains("TVRC"))
        assertTrue(mfHdrs["content-type"]?.firstOrNull().orEmpty().contains("json"))

        // Encoded and raw traversal must be rejected with 403
        val (trav1, _, _) = req("GET", "/../AndroidManifest.xml")
        assertEquals(403, trav1)
        val (trav2, _, _) = req("GET", "/%2e%2e/AndroidManifest.xml")
        assertEquals(403, trav2)

        // SPA fallback for unknown UI route
        val (spaCode, spaBody, _) = req("GET", "/playing")
        assertEquals(200, spaCode)
        assertTrue(spaBody.contains("id=\"tab-playing\""))
    }

    @Test
    fun healthAuthStateAndInvalidJsonContract() {
        val (hCode, hBody, _) = req("GET", "/api/health")
        assertEquals(200, hCode)
        val hj = JSONObject(hBody)
        assertTrue(hj.getBoolean("ok"))
        assertEquals("android-local", hj.getString("mode"))

        val (aCode, aBody, _) = req("GET", "/api/auth/status")
        assertEquals(200, aCode)
        assertFalse(JSONObject(aBody).getBoolean("enabled"))
        assertTrue(JSONObject(aBody).getBoolean("authenticated"))

        val (badCode, badBody, _) = req("PUT", "/api/config", "{not-valid-json")
        assertEquals(400, badCode)
        assertFalse(JSONObject(badBody).getBoolean("ok"))

        val (nfCode, nfBody, _) = req("GET", "/api/unknown")
        assertEquals(404, nfCode)
        assertFalse(JSONObject(nfBody).getBoolean("ok"))
    }

    @Test
    fun libraryFavoriteDeleteLocalImportAndMissingDeleteReturns404() {
        val saved = store.upsert(
            LibItem(id = "video-BV1xx411c7mD", kind = ItemKind.VIDEO, title = "测试视频", bvid = "BV1xx411c7mD", cid = 77)
        )
        store.playback.savePosition(saved, 22_000L)
        store.playback.saveQueue(listOf(saved), repeat = true, reason = "manual")

        // State exposes real queue & resumeMap
        val (stCode, stBody, _) = req("GET", "/api/state")
        assertEquals(200, stCode)
        val st = JSONObject(stBody)
        assertEquals(1, st.getJSONObject("playback").getJSONArray("queue").length())
        assertTrue(st.getJSONObject("resumeMap").has("BV1xx411c7mD:77"))
        assertEquals(22_000L, st.getJSONObject("resumeMap").getJSONObject("BV1xx411c7mD:77").getLong("positionMs"))

        // Favorite toggle
        val (favCode, favBody, _) = req("POST", "/api/library/${saved.id}/favorite")
        assertEquals(200, favCode)
        assertTrue(JSONObject(favBody).getBoolean("favorite"))

        // Import local media
        val localPayload = JSONObject().put(
            "files",
            JSONArray().put(
                JSONObject()
                    .put("path", "/sdcard/Movies/clip.mp4")
                    .put("name", "clip.mp4")
                    .put("url", "tv-local://192.168.10.50:5555/sdcard/Movies/clip.mp4")
            )
        ).toString()
        val (locCode, locBody, _) = req("POST", "/api/library/import-local", localPayload)
        assertEquals(200, locCode)
        assertEquals(1, JSONObject(locBody).getJSONArray("items").length())

        // Delete existing returns 200; deleting missing returns 404 (matches TVRC-web)
        val (del1, _, _) = req("DELETE", "/api/library/${saved.id}")
        assertEquals(200, del1)
        val (del2, _, _) = req("DELETE", "/api/library/${saved.id}")
        assertEquals(404, del2)
    }

    @Test
    fun schedulesCrudToggleRunAndMonitorPatchPreservesThreeSwitches() {
        val item = store.upsert(LibItem(id = "live-21452505", kind = ItemKind.LIVE, title = "测试直播", roomId = 21452505))
        val createPayload = JSONObject()
            .put("title", "晚间直播")
            .put("hour", 20)
            .put("minute", 15)
            .put("days", JSONArray(listOf(1, 3, 5)))
            .put("wake", true)
            .put("itemIds", JSONArray(listOf(item.id)))
            .toString()
        val (cCode, cBody, _) = req("POST", "/api/schedules", createPayload)
        assertEquals(200, cCode)
        val schId = JSONObject(cBody).getJSONObject("schedule").getString("id")

        val (tCode, tBody, _) = req("POST", "/api/schedules/$schId/toggle", """{"enabled":false}""")
        assertEquals(200, tCode)
        assertFalse(JSONObject(tBody).getJSONObject("schedule").getBoolean("enabled"))

        val (uCode, uBody, _) = req("PUT", "/api/schedules/$schId", """{"title":"更新后节目单","hour":21}""")
        assertEquals(200, uCode)
        assertEquals("更新后节目单", JSONObject(uBody).getJSONObject("schedule").getString("title"))
        assertEquals(21, JSONObject(uBody).getJSONObject("schedule").getInt("hour"))

        val (rCode, _, _) = req("POST", "/api/schedules/$schId/run")
        assertEquals(200, rCode)

        val (dCode, _, _) = req("DELETE", "/api/schedules/$schId")
        assertEquals(200, dCode)

        // Monitor add + partial PATCH preserving three switches
        store.addMonitor(MonitorItem(roomId = 21452505, title = "测试主播", enabled = true, priority = 1, allowOverride = true, autoWake = false))
        val (pCode, pBody, _) = req("PATCH", "/api/monitors/21452505", """{"enabled":false}""")
        assertEquals(200, pCode)
        val mon = JSONObject(pBody).getJSONObject("monitor")
        assertFalse(mon.getBoolean("enabled"))
        assertEquals(1, mon.getInt("priority"))
        assertTrue(mon.getBoolean("allowOverride"))
        assertFalse(mon.getBoolean("autoWake"))

        val (chkCode, chkBody, _) = req("POST", "/api/monitors/check-now")
        assertEquals(200, chkCode)
        assertTrue(JSONObject(chkBody).has("checked"))
        assertTrue(JSONObject(chkBody).has("changed"))
    }

    @Test
    fun configPartialUpdateMigrateLegacyCoverAllowlistTvKeyAndDiagnostics() {
        val (c1, b1, _) = req("PUT", "/api/config", """{"tv":"192.168.10.50:5555","switch_seconds":120,"live_qn":400}""")
        assertEquals(200, c1)
        val cfg1 = JSONObject(b1).getJSONObject("config")
        assertEquals("192.168.10.50", cfg1.getString("tv"))
        assertEquals(120, cfg1.getInt("switch_seconds"))
        assertEquals(400, cfg1.getInt("live_qn"))

        // Partial update preserves tv, live_qn=400 and switch_seconds=120
        val (c2, b2, _) = req("PUT", "/api/config", """{"idle_timeout_minutes":30}""")
        assertEquals(200, c2)
        val cfg2 = JSONObject(b2).getJSONObject("config")
        assertEquals("192.168.10.50", cfg2.getString("tv"))
        assertEquals(120, cfg2.getInt("switch_seconds"))
        assertEquals(400, cfg2.getInt("live_qn"))
        assertEquals(30, cfg2.getInt("idle_timeout_minutes"))

        // Invalid legacy JSON returns ok=false (400 on apply)
        val (badMigCode, badMigBody, _) = req("POST", "/api/config/migrate-legacy", """{"text":"{broken","apply":true}""")
        assertEquals(400, badMigCode)
        assertFalse(JSONObject(badMigBody).getBoolean("ok"))

        // Valid legacy dry-run returns migrated config & notes
        val legacyText = JSONObject().put("port", 8099).put("switch_seconds", 90).put("setup_seen", false).toString()
        val (migCode, migBody, _) = req(
            "POST",
            "/api/config/migrate-legacy",
            JSONObject().put("text", legacyText).put("apply", false).toString()
        )
        assertEquals(200, migCode)
        assertTrue(JSONObject(migBody).getBoolean("ok"))
        assertEquals(8100, JSONObject(migBody).getJSONObject("config").getInt("port"))

        // SSRF cover allowlist & protocol check
        val (cov1, _, _) = req("GET", "/api/proxy/cover?url=https%3A%2F%2Fevil-hdslb.com%2Fa.jpg")
        assertEquals(403, cov1)
        val (cov2, _, _) = req("GET", "/api/proxy/cover?url=file%3A%2F%2F%2Fetc%2Fpasswd")
        assertEquals(403, cov2)

        // TV key whitelist rejects unknown key
        val (keyCode, _, _) = req("POST", "/api/tv/key", """{"key":"FORMAT_TV"}""")
        assertEquals(400, keyCode)

        // Repeat endpoint updates persisted repeat state
        val (repCode, repBody, _) = req("PUT", "/api/playback/repeat", """{"repeat":true}""")
        assertEquals(200, repCode)
        assertTrue(JSONObject(repBody).getBoolean("repeat"))
        assertTrue(store.playback.repeat())

        // Diagnostics export & clear
        val (expCode, expBody, _) = req("GET", "/api/diagnostics/export")
        assertEquals(200, expCode)
        assertTrue(expBody.contains("TVStationRemote"))
        val (clrCode, _, _) = req("POST", "/api/diagnostics/clear")
        assertEquals(200, clrCode)
    }

    @Test
    fun sseEventsSendsInitialStateFrame() {
        val conn = (URL("http://127.0.0.1:$port/api/events").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 5_000
            readTimeout = 5_000
        }
        assertEquals(200, conn.responseCode)
        assertTrue(conn.contentType.orEmpty().contains("text/event-stream"))
        BufferedReader(InputStreamReader(conn.inputStream, StandardCharsets.UTF_8)).use { reader ->
            val line1 = reader.readLine()
            val line2 = reader.readLine()
            assertEquals("event: state", line1)
            assertTrue(line2.orEmpty().startsWith("data: {"))
        }
        conn.disconnect()
    }
}
