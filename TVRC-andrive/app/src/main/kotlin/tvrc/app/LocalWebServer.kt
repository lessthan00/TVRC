package tvrc.app

import android.content.res.AssetManager
import org.json.JSONArray
import org.json.JSONObject
import tvrc.core.PlaybackState
import tvrc.core.TvrcVersion
import tvrc.core.adb.AdbKeyStore
import tvrc.core.adb.DadbClient
import tvrc.core.bili.RealBiliArchiveApi
import tvrc.core.bili.RealBiliLiveApi
import tvrc.core.bili.SourceExpander
import tvrc.core.bili.UrlConnectionHttpText
import tvrc.core.bili.UrlConnectionRedirectFollower
import tvrc.core.config.AppConfig
import tvrc.core.config.LegacyConfigMigrator
import tvrc.core.net.HostProbe
import tvrc.core.net.SubnetRescanner
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

/**
 * Local loopback-only HTTP + SSE bridge (127.0.0.1:<ephemeral>) serving the single-source
 * web UI from `assets/web/` (synced from `TVRC-web/public/` during Gradle build) and mapping
 * `/api/...` directly onto the existing Kotlin backend (`Store`, `Ctl`, `PlaybackService`,
 * `LinkImporter`, `SelfTest`, `TvLocalMedia`, `LegacyConfigMigrator`, `DadbClient`).
 */
class LocalWebServer(
    private val appContext: android.content.Context,
    private val assets: AssetManager,
    private val store: Store
) {
    private val pool = Executors.newCachedThreadPool { r -> Thread(r, "tvrc-local-web").apply { isDaemon = true } }
    private val sseClients = CopyOnWriteArrayList<OutputStream>()
    @Volatile private var server: ServerSocket? = null
    @Volatile private var running = false
    var port: Int = 0
        private set

    private companion object {
        const val BUILD_ID = "alpha.13-live-recovery-v2-webview"
    }

    private val changeListener: () -> Unit = { broadcastState() }

    private val mimeTypes = mapOf(
        ".html" to "text/html; charset=utf-8",
        ".css" to "text/css; charset=utf-8",
        ".js" to "application/javascript; charset=utf-8",
        ".mjs" to "application/javascript; charset=utf-8",
        ".json" to "application/json; charset=utf-8",
        ".webmanifest" to "application/manifest+json; charset=utf-8",
        ".svg" to "image/svg+xml",
        ".png" to "image/png",
        ".jpg" to "image/jpeg",
        ".webp" to "image/webp"
    )

    private val tvKeyCodes = mapOf(
        "PLAY_PAUSE" to 85,
        "PLAY" to 126,
        "PAUSE" to 127,
        "VOLUME_UP" to 24,
        "VOLUME_DOWN" to 25,
        "VOLUME_MUTE" to 164,
        "WAKEUP" to 224,
        "SLEEP" to 223,
        "BACK" to 4,
        "HOME" to 3,
        "DPAD_UP" to 19,
        "DPAD_DOWN" to 20,
        "DPAD_LEFT" to 21,
        "DPAD_RIGHT" to 22,
        "DPAD_CENTER" to 23,
        "SEEK_BACK" to 89,
        "SEEK_FWD" to 90
    )

    fun start(): Int {
        if (running) return port
        val ss = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
        server = ss
        port = ss.localPort
        running = true
        Ctl.onChange(changeListener)
        pool.execute {
            while (running) {
                val sock = try { ss.accept() } catch (_: Exception) { break }
                pool.execute { handleClient(sock) }
            }
        }
        return port
    }

    fun stop() {
        running = false
        Ctl.offChange(changeListener)
        sseClients.forEach { runCatching { it.close() } }
        sseClients.clear()
        runCatching { server?.close() }
        pool.shutdownNow()
    }

    private fun handleClient(socket: Socket) {
        var keepOpenForSse = false
        try {
            socket.soTimeout = 15_000
            val input = BufferedInputStream(socket.getInputStream())
            val out = socket.getOutputStream()
            val req = readHttpRequest(input) ?: return
            val rawPath = req.target.substringBefore('?')
            val query = parseQuery(req.target.substringAfter('?', ""))

            if (rawPath == "/api/events" && req.method == "GET") {
                keepOpenForSse = true
                socket.soTimeout = 0
                val header = buildString {
                    append("HTTP/1.1 200 OK\r\n")
                    append("Content-Type: text/event-stream; charset=utf-8\r\n")
                    append("Cache-Control: no-cache\r\n")
                    append("Connection: keep-alive\r\n\r\n")
                }
                out.write(header.toByteArray(StandardCharsets.UTF_8))
                val frame = "event: state\ndata: ${buildStateJson()}\n\n"
                out.write(frame.toByteArray(StandardCharsets.UTF_8))
                out.flush()
                sseClients.add(out)
                // Hold thread open until client disconnects
                while (running && input.read() != -1) {
                    // ignore incoming bytes
                }
                sseClients.remove(out)
                return
            }

            if (rawPath == "/api/proxy/cover" && req.method == "GET") {
                serveCoverProxy(out, query["url"].orEmpty())
                return
            }

            if (rawPath == "/api/tv/screenshot" && req.method == "GET") {
                serveTvScreenshot(out)
                return
            }

            if (rawPath == "/api/diagnostics/export" && req.method == "GET") {
                val txt = buildDiagnosticsText().toByteArray(StandardCharsets.UTF_8)
                writeResponse(
                    out, 200, "text/plain; charset=utf-8", txt,
                    mapOf("Content-Disposition" to "attachment; filename=\"tvrc-diag.txt\"")
                )
                return
            }

            if (rawPath.startsWith("/api/")) {
                val (code, json) = routeApi(req.method, rawPath, query, req.body)
                writeJson(out, code, json)
                return
            }

            serveAsset(out, rawPath)
        } catch (_: Exception) {
            // socket closed or malformed request
        } finally {
            if (!keepOpenForSse) runCatching { socket.close() }
        }
    }

    private fun broadcastState() {
        if (sseClients.isEmpty()) return
        val bytes = "event: state\ndata: ${buildStateJson()}\n\n".toByteArray(StandardCharsets.UTF_8)
        for (out in sseClients) {
            try {
                synchronized(out) {
                    out.write(bytes)
                    out.flush()
                }
            } catch (_: Exception) {
                sseClients.remove(out)
            }
        }
    }

    private fun routeApi(method: String, path: String, query: Map<String, String>, rawBody: String): Pair<Int, String> {
        val body = if (rawBody.isBlank()) {
            JSONObject()
        } else {
            try {
                JSONObject(rawBody)
            } catch (_: Exception) {
                return 400 to errJson("请求 JSON 格式不正确")
            }
        }
        return when {
            path == "/api/health" && method == "GET" -> 200 to JSONObject()
                .put("ok", true)
                .put("version", TvrcVersion.APP)
                .put("buildId", BUILD_ID)
                .put("mode", "android-local")
                .toString()

            path == "/api/auth/status" && method == "GET" -> 200 to JSONObject()
                .put("enabled", false)
                .put("authenticated", true)
                .toString()

            path == "/api/state" && method == "GET" -> 200 to buildStateJson()

            path == "/api/import" && method == "POST" -> handleImport(body.optString("text"))

            path.matches(Regex("^/api/library/[^/]+/favorite$")) && method == "POST" -> {
                val id = decodeSegment(path.removePrefix("/api/library/").removeSuffix("/favorite"))
                val item = store.item(id) ?: return 404 to errJson("条目不存在")
                val next = !item.favorite
                store.setFavorite(id, next)
                Ctl.refresh()
                200 to JSONObject().put("ok", true).put("favorite", next).toString()
            }

            path.startsWith("/api/library/") && method == "DELETE" -> {
                val id = decodeSegment(path.removePrefix("/api/library/"))
                if (store.item(id) == null) return 404 to errJson("条目不存在")
                store.removeItem(id)
                Ctl.refresh()
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/library/import-local" && method == "POST" -> {
                val arr = body.optJSONArray("files") ?: JSONArray()
                val cfg = store.config()
                val added = JSONArray()
                for (i in 0 until arr.length()) {
                    val f = arr.optJSONObject(i) ?: continue
                    val p = f.optString("path")
                    val url = f.optString("url")
                    if (p.isBlank() || url.isBlank()) continue
                    val name = f.optString("name").ifBlank { p.substringAfterLast('/') }
                    val saved = store.upsert(
                        LibItem(
                            id = f.optString("id"),
                            kind = ItemKind.VIDEO,
                            title = name,
                            subtitle = "电视本地 · ${cfg.tvAddress}",
                            sourceUrl = url
                        )
                    )
                    added.put(saved.toJson())
                }
                Ctl.refresh()
                200 to JSONObject().put("ok", true).put("items", added).toString()
            }

            path == "/api/playback/start" && method == "POST" -> handlePlayStart(body)

            path == "/api/playback/stop" && method == "POST" -> {
                PlaybackService.stopPlayback(appContext)
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/playback/retry" && method == "POST" -> {
                val last = store.playback.queue().firstOrNull()
                    ?: return 400 to errJson("没有可重试的内容")
                PlaybackService.playItem(appContext, last.id, "retry")
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/playback/random-favorite" && method == "POST" -> {
                val favs = store.items().filter { it.favorite && !it.isWebPage }
                if (favs.isEmpty()) return 400 to errJson("还没有收藏可播放的内容")
                val pick = favs.random()
                PlaybackService.playItem(appContext, pick.id, "random-favorite")
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/playback/resume" && method == "DELETE" -> {
                val key = query["key"].orEmpty()
                store.items().firstOrNull { (it.bvid ?: it.id) + ":" + (it.cid ?: 0) == key }?.let {
                    store.playback.savePosition(it, 0L)
                }
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/playback/repeat" && method == "PUT" -> {
                val repeat = body.optBoolean("repeat", false)
                store.playback.setRepeat(repeat)
                Ctl.service?.setPlaylistRepeat(repeat)
                Ctl.refresh()
                200 to JSONObject().put("ok", true).put("repeat", repeat).toString()
            }

            path == "/api/playback/next" && method == "POST" -> {
                val ok = Ctl.service?.stepPlaylist(1) ?: false
                if (!ok) return 400 to errJson("当前没有可切换的播放队列")
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/playback/prev" && method == "POST" -> {
                val ok = Ctl.service?.stepPlaylist(-1) ?: false
                if (!ok) return 400 to errJson("当前没有可切换的播放队列")
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/playback/jump" && method == "POST" -> {
                val ok = Ctl.service?.jumpPlaylist(body.optInt("index", 0)) ?: false
                if (!ok) return 400 to errJson("当前没有可跳转的播放队列")
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/schedules" && method == "POST" -> handleScheduleCreate(body)

            path.matches(Regex("^/api/schedules/[^/]+/toggle$")) && method == "POST" -> {
                val id = decodeSegment(path.removePrefix("/api/schedules/").removeSuffix("/toggle"))
                val cur = store.schedules().firstOrNull { it.id == id } ?: return 404 to errJson("节目单不存在")
                val next = if (body.has("enabled")) body.optBoolean("enabled") else !cur.enabled
                store.setScheduleEnabled(id, next)
                val updated = store.schedules().firstOrNull { it.id == id } ?: cur.copy(enabled = next)
                Ctl.refresh()
                200 to JSONObject().put("ok", true).put("schedule", updated.toJson()).toString()
            }

            path.matches(Regex("^/api/schedules/[^/]+/run$")) && method == "POST" -> {
                val id = decodeSegment(path.removePrefix("/api/schedules/").removeSuffix("/run"))
                val s = store.schedules().firstOrNull { it.id == id } ?: return 404 to errJson("节目单不存在")
                val ready = s.allItemIds.filter { store.item(it)?.isWebPage == false }
                if (ready.isEmpty()) return 400 to errJson("节目单中没有可播内容")
                if (ready.size > 1) PlaybackService.playPlaylist(appContext, ready, "schedule")
                else PlaybackService.playItem(appContext, ready.single(), "schedule")
                200 to JSONObject().put("ok", true).toString()
            }

            path.startsWith("/api/schedules/") && method == "PUT" -> handleScheduleUpdate(
                decodeSegment(path.removePrefix("/api/schedules/")), body
            )

            path.startsWith("/api/schedules/") && method == "DELETE" -> {
                store.removeSchedule(decodeSegment(path.removePrefix("/api/schedules/")))
                Ctl.refresh()
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/monitors" && method == "POST" -> handleMonitorAdd(body)

            path == "/api/monitors/check-now" && method == "POST" -> {
                val svc = Ctl.service
                val (checked, changed) = if (svc != null) svc.triggerMonitorCheckNow() else {
                    PlaybackService.ensureRunning(appContext)
                    store.monitors().count { it.enabled } to 0
                }
                200 to JSONObject().put("ok", true).put("checked", checked).put("changed", changed).toString()
            }

            path.startsWith("/api/monitors/") && method == "PATCH" -> {
                val roomId = path.removePrefix("/api/monitors/").toLongOrNull() ?: return 400 to errJson("房间号无效")
                val m = store.monitors().firstOrNull { it.roomId == roomId } ?: return 404 to errJson("监控项不存在")
                val next = m.copy(
                    enabled = if (body.has("enabled")) body.optBoolean("enabled") else m.enabled,
                    priority = if (body.has("priority")) body.optInt("priority") else m.priority,
                    allowOverride = if (body.has("allowOverride")) body.optBoolean("allowOverride") else m.allowOverride,
                    autoWake = if (body.has("autoWake")) body.optBoolean("autoWake") else m.autoWake,
                    title = body.optString("title").ifBlank { m.title }
                )
                store.updateMonitor(next)
                Ctl.refresh()
                200 to JSONObject().put("ok", true).put("monitor", next.toJson()).toString()
            }

            path.startsWith("/api/monitors/") && method == "DELETE" -> {
                val roomId = path.removePrefix("/api/monitors/").toLongOrNull() ?: return 400 to errJson("房间号无效")
                store.removeMonitor(roomId)
                Ctl.refresh()
                200 to JSONObject().put("ok", true).toString()
            }

            path == "/api/config" && method == "PUT" -> handleSaveConfig(body)

            path == "/api/config/migrate-legacy" && method == "POST" -> handleMigrateLegacy(body)

            path == "/api/tv/connect" && method == "POST" -> handleConnectTv(body)

            path == "/api/tv/scan" && method == "POST" -> handleScanLan()

            path == "/api/tv/probe" && method == "POST" -> 200 to JSONObject()
                .put("ok", true)
                .put("probe", buildProbeJson())
                .toString()

            path == "/api/tv/key" && method == "POST" -> handleTvKey(body.optString("key"))

            path == "/api/tv/local-media" && method == "POST" -> handleLocalMedia()

            path == "/api/tvs/check" && method == "POST" -> handleCheckMultipleTvs(body.optString("addresses"))

            path == "/api/selftest" && method == "POST" -> handleSelfTest()

            path == "/api/diagnostics/clear" && method == "POST" -> {
                store.clearDiagnostics()
                Ctl.refresh()
                200 to JSONObject().put("ok", true).toString()
            }

            else -> 404 to errJson("未知接口: $method $path")
        }
    }

    private fun handleImport(rawText: String): Pair<Int, String> {
        val http = UrlConnectionHttpText()
        val liveApi = RealBiliLiveApi(http, liveQn = store.config().liveQn)
        val importer = LinkImporter(
            expander = SourceExpander(follower = UrlConnectionRedirectFollower()),
            liveApi = liveApi,
            archive = RealBiliArchiveApi(http),
            viewApi = ViewInfoApi(http)
        )
        val lines = LinkBatch.split(rawText)
        if (lines.isEmpty()) return 400 to errJson("请输入至少一条链接、BV 号或直播间号")
        val added = JSONArray()
        val results = JSONArray()
        var okCount = 0
        for (line in lines.take(50)) {
            when (val outcome = importer.import(line)) {
                is ImportOutcome.Ok -> {
                    for (it in outcome.items) {
                        val saved = store.upsert(it)
                        added.put(saved.toJson())
                        results.put(JSONObject().put("ok", true).put("title", saved.title).put("id", saved.id))
                        okCount += 1
                    }
                }
                is ImportOutcome.Fail -> {
                    results.put(JSONObject().put("ok", false).put("input", line).put("error", outcome.reason))
                }
            }
        }
        Ctl.refresh()
        return (if (okCount > 0) 200 else 400) to JSONObject()
            .put("ok", okCount > 0)
            .put("items", added)
            .put("results", results)
            .toString()
    }

    private fun handlePlayStart(body: JSONObject): Pair<Int, String> {
        val repeat = body.optBoolean("repeat", false)
        val itemIds = body.optJSONArray("itemIds")
        if (itemIds != null && itemIds.length() > 0) {
            val ids = (0 until itemIds.length()).mapNotNull { itemIds.optString(it).takeIf { s -> s.isNotBlank() } }
            PlaybackService.playPlaylist(appContext, ids, "manual", repeat)
            return 200 to JSONObject().put("ok", true).toString()
        }
        val itemId = body.optString("episodeId").ifBlank { body.optString("itemId") }
        if (itemId.isNotBlank()) {
            PlaybackService.playItem(appContext, itemId, "manual")
            return 200 to JSONObject().put("ok", true).toString()
        }
        val items = body.optJSONArray("items")
        val first = items?.optJSONObject(0)
        val roomId = first?.optLong("roomId") ?: 0L
        if (roomId > 0L) {
            PlaybackService.playRoom(appContext, roomId, "manual")
            return 200 to JSONObject().put("ok", true).toString()
        }
        return 400 to errJson("未指定可播内容")
    }

    private fun handleScheduleCreate(body: JSONObject): Pair<Int, String> {
        val hour = body.optInt("hour", -1)
        val minute = body.optInt("minute", -1)
        if (hour !in 0..23 || minute !in 0..59) return 400 to errJson("时间格式不正确")
        val idsArr = body.optJSONArray("itemIds")
        val ids = idsArr?.let { a -> (0 until a.length()).mapNotNull { a.optString(it).takeIf { s -> s.isNotBlank() } } }.orEmpty()
        if (ids.isEmpty()) return 400 to errJson("请至少选择一个可播条目")
        val daysArr = body.optJSONArray("days")
        val days = daysArr?.let { a -> (0 until a.length()).map { a.optInt(it) }.filter { it in 1..7 }.toSet() }.orEmpty()
        val title = body.optString("title").trim().ifBlank { store.item(ids.first())?.title ?: "定时播放" }
        val item = ScheduleItem(
            id = "",
            itemId = ids.first(),
            itemIds = ids,
            title = title,
            hour = hour,
            minute = minute,
            days = days,
            wake = body.optBoolean("wake", true),
            enabled = body.optBoolean("enabled", true)
        )
        store.addSchedule(item)
        val saved = store.schedules().firstOrNull { it.title == title && it.hour == hour && it.minute == minute && it.itemId == item.itemId } ?: item
        Ctl.refresh()
        return 200 to JSONObject().put("ok", true).put("schedule", saved.toJson()).toString()
    }

    private fun handleScheduleUpdate(id: String, body: JSONObject): Pair<Int, String> {
        val prev = store.schedules().firstOrNull { it.id == id } ?: return 404 to errJson("节目单不存在")
        val idsArr = body.optJSONArray("itemIds")
        val ids = if (idsArr != null && idsArr.length() > 0) {
            (0 until idsArr.length()).mapNotNull { idsArr.optString(it).takeIf { s -> s.isNotBlank() } }
        } else prev.allItemIds
        val days = if (body.has("days")) {
            val a = body.optJSONArray("days")
            a?.let { (0 until it.length()).map { idx -> it.optInt(idx) }.filter { d -> d in 1..7 }.toSet() }.orEmpty()
        } else prev.days
        val updated = prev.copy(
            title = body.optString("title").trim().ifBlank { prev.title },
            hour = if (body.has("hour")) body.optInt("hour", prev.hour).coerceIn(0, 23) else prev.hour,
            minute = if (body.has("minute")) body.optInt("minute", prev.minute).coerceIn(0, 59) else prev.minute,
            days = days,
            wake = if (body.has("wake")) body.optBoolean("wake") else prev.wake,
            itemId = ids.firstOrNull().orEmpty(),
            itemIds = ids
        )
        store.updateSchedule(updated)
        if (body.has("enabled")) store.setScheduleEnabled(id, body.optBoolean("enabled"))
        val persisted = store.schedules().firstOrNull { it.id == id } ?: updated
        Ctl.refresh()
        return 200 to JSONObject().put("ok", true).put("schedule", persisted.toJson()).toString()
    }

    private fun handleMonitorAdd(body: JSONObject): Pair<Int, String> {
        val raw = body.optString("room").ifBlank { body.optString("roomId") }
        val match = Regex("(\\d{1,12})").find(raw) ?: return 400 to errJson("请输入有效的直播间号")
        val roomId = match.groupValues[1].toLong()
        val info = runCatching { RealBiliLiveApi(UrlConnectionHttpText()).roomInfo(roomId) }.getOrNull()
        val title = body.optString("title").ifBlank { info?.title ?: "直播间 $roomId" }
        val item = MonitorItem(
            roomId = roomId,
            title = title,
            enabled = true,
            priority = body.optInt("priority", 0),
            allowOverride = body.optBoolean("allowOverride", false),
            autoWake = body.optBoolean("autoWake", true),
            lastLive = info?.live == true,
            lastChangeAt = System.currentTimeMillis()
        )
        store.addMonitor(item)
        PlaybackService.ensureRunning(appContext)
        Ctl.refresh()
        return 200 to JSONObject().put("ok", true).put("monitor", item.toJson()).toString()
    }

    private fun handleSaveConfig(body: JSONObject): Pair<Int, String> {
        val old = store.config()
        if (body.has("auto_resume")) store.playback.autoResume = body.optBoolean("auto_resume", true)
        if (body.has("idle_random_favorite")) store.playback.randomFavorites = body.optBoolean("idle_random_favorite", false)
        if (body.has("idle_content_id")) store.playback.fallbackId = body.optString("idle_content_id", "")

        val tvRaw = if (body.has("tv")) body.optString("tv").trim() else old.tvAddress
        val (tvHost, tvPort) = parseHostPort(tvRaw, 5555)
        val next = old.copy(
            tvHost = tvHost,
            tvPort = tvPort,
            publicHost = if (body.has("public_host")) body.optString("public_host").trim() else old.publicHost,
            liveQn = if (body.has("live_qn")) body.optInt("live_qn", old.liveQn) else old.liveQn,
            port = if (body.has("port")) body.optInt("port", old.port) else old.port,
            switchSeconds = if (body.has("switch_seconds")) body.optInt("switch_seconds", old.switchSeconds) else old.switchSeconds,
            statusSeconds = if (body.has("status_seconds")) body.optInt("status_seconds", old.statusSeconds) else old.statusSeconds,
            idleTimeoutMinutes = if (body.has("idle_timeout_minutes")) body.optInt("idle_timeout_minutes", old.idleTimeoutMinutes) else old.idleTimeoutMinutes,
            mpvPkg = if (body.has("mpv_pkg")) body.optString("mpv_pkg").trim().ifBlank { old.mpvPkg } else old.mpvPkg,
            mpvActivity = if (body.has("mpv_activity")) body.optString("mpv_activity").trim().ifBlank { old.mpvActivity } else old.mpvActivity,
            wizardCompleted = true
        )
        val errors = store.saveConfig(next)
        if (errors.isNotEmpty()) {
            return 400 to JSONObject().put("ok", false).put("errors", JSONArray(errors)).toString()
        }
        Ctl.refresh()
        return 200 to JSONObject().put("ok", true).put("config", configToJson(next)).toString()
    }

    private fun configToJson(cfg: AppConfig): JSONObject = JSONObject()
        .put("tv", cfg.tvAddress)
        .put("public_host", cfg.publicHost)
        .put("live_qn", cfg.liveQn)
        .put("port", cfg.port)
        .put("switch_seconds", cfg.switchSeconds)
        .put("status_seconds", cfg.statusSeconds)
        .put("idle_timeout_minutes", cfg.idleTimeoutMinutes)
        .put("mpv_pkg", cfg.mpvPkg)
        .put("mpv_activity", cfg.mpvActivity)
        .put("control_mode", "adb")
        .put("auto_resume", store.playback.autoResume)
        .put("idle_random_favorite", store.playback.randomFavorites)
        .put("idle_content_id", store.playback.fallbackId)
        .put("repeat_playlist", store.playback.repeat())

    private fun handleMigrateLegacy(body: JSONObject): Pair<Int, String> {
        val text = body.optString("text")
        val validJson = runCatching { JSONObject(text) }.isSuccess
        if (!validJson) {
            val code = if (body.optBoolean("apply", false)) 400 else 200
            return code to JSONObject()
                .put("ok", false)
                .put("config", configToJson(store.config()))
                .put("notes", JSONArray(listOf("原配置不是合法 JSON")))
                .put("errors", JSONArray(listOf("JSON 解析失败")))
                .toString()
        }
        val res = LegacyConfigMigrator.migrateText(text)
        if (body.optBoolean("apply", false)) {
            val errs = store.saveConfig(res.config)
            if (errs.isNotEmpty()) return 400 to errJson(errs.joinToString("；"))
            Ctl.refresh()
        }
        return 200 to JSONObject()
            .put("ok", true)
            .put("config", configToJson(res.config))
            .put("notes", JSONArray(res.notes))
            .put("errors", JSONArray())
            .toString()
    }

    private fun handleConnectTv(body: JSONObject): Pair<Int, String> {
        val raw = body.optString("address").trim().ifBlank { store.config().tvAddress }
        if (raw.isBlank()) return 400 to errJson("请填写电视地址")
        val (host, port) = parseHostPort(raw, 5555)
        val keyStore = AdbKeyStore(store.keyDir, "adbkey")
        return try {
            DadbClient(host, port, keyStore).use { client ->
                if (!client.connect()) return 400 to errJson("请在电视上点击允许调试授权")
                val check = client.shell("echo TVRC_OK", 6_000)
                if (!check.ok || !check.stdout.contains("TVRC_OK")) {
                    return 400 to errJson("电视未响应 ADB shell")
                }
            }
            if (body.optBoolean("save", false)) {
                store.saveConfig(store.config().copy(tvHost = host, tvPort = port, wizardCompleted = true))
            }
            Ctl.onStatusChanged(Ctl.proxyPort, true, Ctl.tvPlaying)
            200 to JSONObject()
                .put("ok", true)
                .put("connected", true)
                .put("authorized", true)
                .put("target", "$host:$port")
                .put("detail", "已连接 $host:$port")
                .toString()
        } catch (e: Exception) {
            400 to errJson(e.message ?: "连接失败")
        }
    }

    private fun handleScanLan(): Pair<Int, String> {
        val t0 = System.currentTimeMillis()
        val localIp = LanAddress.localIpv4()
        val prefix = localIp.substringBeforeLast('.', "192.168.1")
        val cidr = "$prefix.0/24"
        val ports = listOf(5555, 5556, 5557, 4444)
        val found = JSONArray()
        val seen = mutableSetOf<String>()
        for (p in ports) {
            val probe = HostProbe { h, pt ->
                runCatching {
                    Socket().use { s -> s.connect(InetSocketAddress(h, pt), 260) }
                    true
                }.getOrDefault(false)
            }
            val hits = SubnetRescanner(probe, parallelism = 40).scan(cidr, p)
            for (ip in hits) {
                val addr = "$ip:$p"
                if (seen.add(addr)) {
                    found.put(
                        JSONObject()
                            .put("ip", ip)
                            .put("port", p)
                            .put("address", addr)
                            .put("name", "")
                            .put("source", "TCP $p")
                            .put("isDefaultPort", p == 5555)
                            .put("reachable", true)
                            .put("category", "adb")
                    )
                }
            }
        }
        return 200 to JSONObject()
            .put("ok", true)
            .put("subnet", cidr)
            .put("selfIp", localIp)
            .put("scannedPorts", JSONArray(ports))
            .put("elapsedMs", System.currentTimeMillis() - t0)
            .put("found", found)
            .put("mediaDevices", JSONArray())
            .put("otherDevices", JSONArray())
            .put("unreachableDevices", JSONArray())
            .toString()
    }

    private fun handleTvKey(keyName: String): Pair<Int, String> {
        val code = tvKeyCodes[keyName.uppercase()] ?: return 400 to errJson("不支持的按键")
        val cfg = store.config()
        if (cfg.tvHost.isBlank()) return 400 to errJson("未配置电视地址")
        return try {
            val active = Ctl.service?.activeAdbShell(cfg)
            if (active != null) active("input keyevent $code", 5_000)
            else DadbClient(cfg.tvHost, cfg.tvPort, AdbKeyStore(store.keyDir, "adbkey")).use { c ->
                c.connect()
                c.shell("input keyevent $code", 5_000)
            }
            200 to JSONObject().put("ok", true).put("key", keyName).toString()
        } catch (e: Exception) {
            400 to errJson(e.message ?: "发送按键失败")
        }
    }

    private fun handleLocalMedia(): Pair<Int, String> = try {
        val items = TvLocalMedia.list(store.config(), store)
        val files = JSONArray()
        for (it in items) {
            files.put(
                JSONObject()
                    .put("id", it.id)
                    .put("name", it.title)
                    .put("path", it.sourceUrl.substringAfter("://").substringAfter('/'))
                    .put("root", it.subtitle)
                    .put("url", it.sourceUrl)
            )
        }
        200 to JSONObject().put("ok", true).put("files", files).put("diagnostics", JSONArray()).toString()
    } catch (e: Exception) {
        400 to errJson(e.message ?: "扫描失败")
    }

    private fun handleCheckMultipleTvs(rawList: String): Pair<Int, String> {
        val addrs = rawList.split(Regex("[\\r\\n,;，；\\s]+")).map { it.trim() }.filter { it.isNotEmpty() }
        val results = JSONArray()
        for (addr in addrs.take(20)) {
            val (h, p) = parseHostPort(addr, 5555)
            val t0 = System.currentTimeMillis()
            val ok = runCatching {
                Socket().use { s -> s.connect(InetSocketAddress(h, p), 2_000) }
                true
            }.getOrDefault(false)
            results.put(
                JSONObject()
                    .put("address", "$h:$p")
                    .put("ok", ok)
                    .put("detail", if (ok) "TCP 端口可达" else "连接超时或拒绝")
                    .put("elapsedMs", System.currentTimeMillis() - t0)
            )
        }
        return 200 to JSONObject().put("ok", true).put("results", results).toString()
    }

    private fun handleSelfTest(): Pair<Int, String> {
        val cfg = store.config()
        val items = SelfTest.run(cfg, store, Ctl.service?.activeAdbShell(cfg))
        val arr = JSONArray()
        for (it in items) {
            arr.put(
                JSONObject()
                    .put("name", it.name)
                    .put("required", it.required)
                    .put("ok", it.ok)
                    .put("detail", it.detail)
            )
        }
        return 200 to JSONObject().put("ok", true).put("items", arr).toString()
    }

    private fun serveTvScreenshot(out: OutputStream) {
        writeJson(out, 400, errJson("安卓端暂不支持直接抓图，请在「电视实机状态」查看播放器探测状态"))
    }

    private fun serveCoverProxy(out: OutputStream, rawUrl: String) {
        val allowed = runCatching {
            val u = URL(rawUrl)
            val proto = u.protocol.lowercase()
            val h = u.host.lowercase()
            (proto == "https" || proto == "http") &&
                (h == "hdslb.com" || h.endsWith(".hdslb.com") || h == "bilivideo.com" || h.endsWith(".bilivideo.com"))
        }.getOrDefault(false)
        if (!allowed) {
            writeResponse(out, 403, "text/plain", "forbidden".toByteArray())
            return
        }
        val conn = (URL(rawUrl).openConnection() as HttpURLConnection).apply {
            connectTimeout = 6_000
            readTimeout = 8_000
            setRequestProperty("Referer", "https://www.bilibili.com/")
        }
        try {
            val bytes = conn.inputStream.use { it.readBytes() }
            writeResponse(out, 200, conn.contentType ?: "image/jpeg", bytes, mapOf("Cache-Control" to "public, max-age=86400"))
        } finally {
            conn.disconnect()
        }
    }

    private fun serveAsset(out: OutputStream, rawPath: String) {
        val decoded = runCatching { URLDecoder.decode(rawPath, "UTF-8") }.getOrDefault(rawPath)
        val clean = if (decoded == "/" || decoded.isBlank()) "index.html" else decoded.trimStart('/')
        if (clean.contains("..") || clean.contains("\\") || clean.startsWith("/")) {
            writeResponse(out, 403, "text/plain", "forbidden".toByteArray())
            return
        }
        val assetPath = "web/$clean"
        val bytes = try {
            assets.open(assetPath).use { it.readBytes() }
        } catch (_: Exception) {
            assets.open("web/index.html").use { it.readBytes() }
        }
        val ext = "." + clean.substringAfterLast('.', "html").lowercase()
        val mime = mimeTypes[ext] ?: "application/octet-stream"
        writeResponse(out, 200, mime, bytes, mapOf("Cache-Control" to "no-store"))
    }

    private fun buildStateJson(): String {
        val cfg = store.config()
        val pb = Ctl.state
        val stateName = when (pb) {
            is PlaybackState.Idle -> "IDLE"
            is PlaybackState.Starting -> "STARTING"
            is PlaybackState.Playing -> "PLAYING"
            is PlaybackState.Switching -> "SWITCHING"
            is PlaybackState.Error -> "ERROR"
        }
        val libArr = JSONArray()
        for (it in store.items()) {
            libArr.put(
                it.toJson()
                    .put("isWebPage", it.isWebPage)
                    .put("isCollection", it.isCollection)
                    .put("cover", "")
            )
        }
        val schArr = JSONArray().also { a -> store.schedules().forEach { a.put(it.toJson()) } }
        val monArr = JSONArray().also { a -> store.monitors().forEach { a.put(it.toJson()) } }
        val recArr = JSONArray().also { a -> store.runs().forEach { a.put(it.toJson()) } }
        val trArr = JSONArray().also { a -> store.traces(100).forEach { a.put(it.toJson()) } }

        val cfgJson = configToJson(cfg)

        val liveSnap = Ctl.service?.playlistSnapshot()
        val queueItems = liveSnap?.first?.ifEmpty { store.playback.queue() } ?: store.playback.queue()
        val queueIndex = (liveSnap?.second ?: 0).coerceIn(0, (queueItems.size - 1).coerceAtLeast(0))
        val queueArr = JSONArray().also { a -> queueItems.forEach { a.put(it.toJson()) } }
        val activeItem = Ctl.currentItem
        val current = when {
            activeItem != null -> activeItem.toJson().put("cover", "")
            Ctl.playingTitle.isNotBlank() -> JSONObject().put("id", "active").put("title", Ctl.playingTitle).put("kind", "LIVE")
            else -> JSONObject.NULL
        }
        val resumeObj = JSONObject()
        for ((k, pos) in store.playback.resumeEntries()) {
            resumeObj.put(k, JSONObject().put("positionMs", pos).put("durationMs", 0L))
        }

        return JSONObject()
            .put(
                "meta", JSONObject()
                    .put("version", TvrcVersion.APP)
                    .put("buildId", BUILD_ID)
                    .put("localIp", LanAddress.localIpv4())
                    .put("platform", "android")
            )
            .put("auth", JSONObject().put("enabled", false))
            .put("config", cfgJson)
            .put("library", libArr)
            .put("schedules", schArr)
            .put("monitors", monArr)
            .put("records", recArr)
            .put("traces", trArr)
            .put("resumeMap", resumeObj)
            .put(
                "adb", JSONObject()
                    .put("connected", Ctl.tvAlive)
                    .put("authorized", Ctl.tvAlive)
                    .put("target", cfg.tvAddress)
                    .put("detail", if (Ctl.tvAlive) "已连接" else "未连接")
            )
            .put("tvProbe", buildProbeJson())
            .put(
                "playback", JSONObject()
                    .put("state", stateName)
                    .put("queue", queueArr)
                    .put("index", queueIndex)
                    .put("current", current)
                    .put("repeat", liveSnap?.third ?: store.playback.repeat())
                    .put("userStopped", Ctl.userStopped)
                    .put("lastTrigger", store.playback.reason())
                    .put("lastError", if (pb is PlaybackState.Error) JSONObject().put("code", pb.kind.name).put("title", pb.kind.userText).put("detail", pb.detail) else JSONObject.NULL)
            )
            .put(
                "relay", JSONObject()
                    .put("activeStreams", if (Ctl.relayActiveStreams > 0) Ctl.relayActiveStreams else if (Ctl.proxyPort > 0 && Ctl.tvPlaying) 1 else 0)
                    .put("totalRequests", Ctl.relayRequests)
                    .put("totalBytes", Ctl.relayBytes)
            )
            .toString()
    }

    private fun buildProbeJson(): JSONObject {
        val probe = Ctl.lastProbe
        val sessionObj = if (probe?.state != null) {
            val label = when (probe.state) {
                0 -> "无"; 1 -> "已停止"; 2 -> "暂停"; 3 -> "播放中"; 4 -> "快进"; 5 -> "快退"; 6 -> "缓冲中"; 7 -> "出错"; 8 -> "连接中"
                else -> "状态 ${probe.state}"
            }
            JSONObject()
                .put("playing", probe.playing)
                .put("state", probe.state)
                .put("stateLabel", label)
                .put("positionMs", probe.positionMs ?: JSONObject.NULL)
                .put("durationMs", probe.durationMs ?: JSONObject.NULL)
        } else JSONObject.NULL
        return JSONObject()
            .put("at", if (Ctl.lastProbeAt > 0L) Ctl.lastProbeAt else System.currentTimeMillis())
            .put("reachable", Ctl.tvAlive)
            .put("mpvAlive", probe?.alive ?: Ctl.tvAlive)
            .put("foregroundPkg", "")
            .put("mpvInForeground", JSONObject.NULL)
            .put("session", sessionObj)
            .put("statusText", Ctl.mediaText.ifBlank { if (Ctl.tvPlaying) "电视确认播放中" else "" })
            .put("relayActive", Ctl.relayActiveStreams > 0 || (Ctl.proxyPort > 0 && Ctl.tvPlaying))
    }

    private fun buildDiagnosticsText(): String = buildString {
        appendLine("=== TVStationRemote (Android WebView) 诊断包 ===")
        appendLine("构建标识: $BUILD_ID")
        appendLine("本机局域网: ${LanAddress.localIpv4()}")
        appendLine("电视地址: ${store.config().tvAddress.ifBlank { "未配置" }}")
        appendLine("状态: ${Ctl.stateText()} | ${Ctl.playingTitle}")
        appendLine()
        appendLine("--- 最近轨迹 ---")
        store.traces(80).forEach {
            appendLine("[${it.area}/${it.action}] ${it.status.label} ${it.summary} ${it.details}")
        }
    }

    private fun parseHostPort(raw: String, defaultPort: Int): Pair<String, Int> {
        val t = raw.trim()
        if (t.isBlank()) return "" to defaultPort
        val idx = t.lastIndexOf(':')
        if (idx <= 0 || idx == t.length - 1) return t to defaultPort
        val p = t.substring(idx + 1).toIntOrNull() ?: defaultPort
        return t.substring(0, idx).trim() to p
    }

    private fun parseQuery(qs: String): Map<String, String> {
        if (qs.isBlank()) return emptyMap()
        return qs.split('&').mapNotNull {
            val i = it.indexOf('=')
            if (i <= 0) null
            else URLDecoder.decode(it.substring(0, i), "UTF-8") to URLDecoder.decode(it.substring(i + 1), "UTF-8")
        }.toMap()
    }

    private fun decodeSegment(s: String): String = runCatching { URLDecoder.decode(s, "UTF-8") }.getOrDefault(s)

    private fun errJson(msg: String): String = JSONObject().put("ok", false).put("error", msg).toString()

    private fun writeJson(out: OutputStream, status: Int, json: String) {
        writeResponse(out, status, "application/json; charset=utf-8", json.toByteArray(StandardCharsets.UTF_8))
    }

    private fun writeResponse(
        out: OutputStream,
        status: Int,
        contentType: String,
        body: ByteArray,
        extraHeaders: Map<String, String> = emptyMap()
    ) {
        val reason = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            403 -> "Forbidden"
            404 -> "Not Found"
            else -> "Error"
        }
        val sb = StringBuilder()
        sb.append("HTTP/1.1 $status $reason\r\n")
        sb.append("Content-Type: $contentType\r\n")
        sb.append("Content-Length: ${body.size}\r\n")
        sb.append("Connection: close\r\n")
        for ((k, v) in extraHeaders) sb.append("$k: $v\r\n")
        sb.append("\r\n")
        out.write(sb.toString().toByteArray(StandardCharsets.UTF_8))
        out.write(body)
        out.flush()
    }

    private data class HttpReq(val method: String, val target: String, val body: String)

    private fun readHttpRequest(input: BufferedInputStream): HttpReq? {
        val headerBuf = ByteArrayOutputStream()
        var matched = 0
        while (true) {
            val b = input.read()
            if (b == -1) return null
            headerBuf.write(b)
            matched = when (matched) {
                0, 2 -> if (b == '\r'.code) matched + 1 else 0
                1 -> if (b == '\n'.code) 2 else 0
                3 -> if (b == '\n'.code) 4 else 0
                else -> 0
            }
            if (matched == 4) break
            if (headerBuf.size() > 64 * 1024) return null
        }
        val lines = headerBuf.toString(StandardCharsets.UTF_8.name()).split("\r\n")
        val first = lines.firstOrNull()?.split(' ') ?: return null
        if (first.size < 2) return null
        var contentLength = 0
        for (line in lines.drop(1)) {
            val i = line.indexOf(':')
            if (i > 0 && line.substring(0, i).trim().equals("content-length", ignoreCase = true)) {
                contentLength = line.substring(i + 1).trim().toIntOrNull() ?: 0
            }
        }
        val bodyBytes = if (contentLength in 1..(2 * 1024 * 1024)) {
            val buf = ByteArray(contentLength)
            var read = 0
            while (read < contentLength) {
                val n = input.read(buf, read, contentLength - read)
                if (n <= 0) break
                read += n
            }
            buf.copyOf(read)
        } else ByteArray(0)
        return HttpReq(first[0].uppercase(), first[1], String(bodyBytes, StandardCharsets.UTF_8))
    }
}
