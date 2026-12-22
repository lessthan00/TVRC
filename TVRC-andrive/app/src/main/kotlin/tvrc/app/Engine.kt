package tvrc.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import tvrc.core.AppGraph
import tvrc.core.IdleReason
import tvrc.core.Mode
import tvrc.core.PlaybackState
import tvrc.core.Session
import tvrc.core.TvController
import tvrc.core.TvStatus
import tvrc.core.adb.AdbKeyStore
import tvrc.core.adb.AdbTvController
import tvrc.core.adb.AdbTransport
import tvrc.core.adb.DadbClient
import tvrc.core.adb.ShellResult
import tvrc.core.bili.BiliLiveApi
import tvrc.core.bili.FlvStream
import tvrc.core.bili.RealBiliLiveApi
import tvrc.core.bili.RealVideoUrlResolver
import tvrc.core.bili.VideoTargets
import tvrc.core.bili.UrlConnectionHttpText
import tvrc.core.config.AppConfig
import tvrc.core.http.HttpUrlConnectionFetcher
import tvrc.core.http.MediaTransferEvent
import tvrc.core.http.MediaPhase
import tvrc.core.http.MediaFailure
import tvrc.core.json.arrOrNull
import tvrc.core.json.Json
import tvrc.core.json.field
import tvrc.core.json.longOrNull
import tvrc.core.json.strOrNull
import tvrc.core.media.AdbMediaSessionSource
import java.net.Inet4Address
import java.net.NetworkInterface
import java.text.SimpleDateFormat
import java.util.Collections
import java.util.Date
import java.util.Locale
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

/** 起播后播放器始终未出现时，停止队列并报告失败。 */
private const val PLAYLIST_START_TIMEOUT_MS = 120_000L
/** 顺序播放：连续几次探针确认「已停止」才切下一条，避免缓冲抖动误判。 */
private const val PLAYLIST_END_PROBES = 2

/** 本机在局域网里的 IPv4（电视要能访问到手机，绝不能给 127.0.0.1）。 */
object LanAddress {
    fun localIpv4(): String {
        return runCatching {
            val all = Collections.list(NetworkInterface.getNetworkInterfaces())
            all.asSequence()
                .filter { it.isUp && !it.isLoopback }
                .sortedBy { iface ->
                    when {
                        iface.name.startsWith("wlan") || iface.name.startsWith("eth") -> 0
                        iface.isPointToPoint || iface.name.startsWith("tun") || iface.name.startsWith("ppp") -> 2
                        else -> 1
                    }
                }
                .flatMap { Collections.list(it.inetAddresses).asSequence() }
                .filterIsInstance<Inet4Address>()
                .firstOrNull { it.isSiteLocalAddress }
                ?.hostAddress
        }.getOrNull() ?: "127.0.0.1"
    }
}

/**
 * 进程内单点状态（UI 与服务之间的唯一桥）。
 *
 * 为什么不用 Binder/LiveData：首版只有「一个 Activity + 一个前台服务」，
 * 用单例 + 主线程回调最省事，也不会因为 Service 被系统重启而丢监听。
 */
object Ctl {

    @Volatile
    var store: Store? = null

    @Volatile
    var service: PlaybackService? = null

    @Volatile
    var activityVisible: Boolean = false

    @Volatile
    var state: PlaybackState = PlaybackState.Idle(0L, IdleReason.NEVER_STARTED)
        private set

    @Volatile
    var proxyPort: Int = 0
        private set

    @Volatile
    var playingTitle: String = ""
        private set

    @Volatile
    var currentItem: LibItem? = null
        private set

    @Volatile
    var lastProbe: TvStatus? = null
        private set

    @Volatile
    var lastProbeAt: Long = 0L
        private set

    @Volatile
    var relayRequests: Long = 0L
        private set

    @Volatile
    var relayBytes: Long = 0L
        private set

    private val activeRelayReqIds = java.util.concurrent.ConcurrentHashMap.newKeySet<Long>()
    private val lastBytesByReqId = java.util.concurrent.ConcurrentHashMap<Long, Long>()

    val relayActiveStreams: Int
        get() = activeRelayReqIds.size

    @Volatile
    var tvAlive: Boolean = false
        private set

    @Volatile
    var tvPlaying: Boolean = false
        private set

    @Volatile
    var toast: String = ""
        private set

    @Volatile
    var mediaText: String = ""
        private set

    fun onMediaText(text: String) {
        mediaText = text
        refresh()
    }

    /** 用户手动按过停止：监控抢播默认必须尊重它（R-08 规则）。 */
    @Volatile
    var userStopped: Boolean = false
        private set

    private val listeners = CopyOnWriteArrayList<() -> Unit>()
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newFixedThreadPool(2)

    fun onChange(cb: () -> Unit) {
        listeners += cb
    }

    fun offChange(cb: () -> Unit) {
        listeners -= cb
    }

    fun refresh() {
        main.post { listeners.toList().forEach { runCatching { it() } } }
    }

    fun bg(task: () -> Unit) {
        io.execute { runCatching(task) }
    }

    fun onState(s: PlaybackState) {
        state = s
        if (s is PlaybackState.Error) tvPlaying = false
        refresh()
    }

    fun onStatusChanged(port: Int, alive: Boolean, playing: Boolean) {
        if (port > 0) proxyPort = port
        tvAlive = alive
        tvPlaying = playing
        refresh()
    }

    fun onPlaying(title: String) {
        playingTitle = title
        mediaText = "等待电视请求媒体（画面状态未知）"
        refresh()
    }

    fun onPlaying(item: LibItem) {
        currentItem = item
        playingTitle = item.title
        mediaText = "等待电视请求媒体（画面状态未知）"
        refresh()
    }

    fun onProbe(status: TvStatus) {
        lastProbe = status
        lastProbeAt = System.currentTimeMillis()
    }

    fun onRelayEvent(event: MediaTransferEvent) {
        if (event.phase == MediaPhase.REQUEST) {
            relayRequests += 1L
            if (!event.headOnly) activeRelayReqIds.add(event.requestId)
        } else if (event.phase == MediaPhase.FIRST_BYTE || event.phase == MediaPhase.PROGRESS || event.phase == MediaPhase.END || event.phase == MediaPhase.FAILURE) {
            val prev = lastBytesByReqId[event.requestId] ?: 0L
            if (event.bytes > prev) {
                relayBytes += (event.bytes - prev)
                lastBytesByReqId[event.requestId] = event.bytes
            }
            if (event.phase == MediaPhase.END || event.phase == MediaPhase.FAILURE) {
                activeRelayReqIds.remove(event.requestId)
                lastBytesByReqId.remove(event.requestId)
            }
        }
    }

    fun onExplicitPlay() {
        userStopped = false
    }

    fun onUserStopped() {
        userStopped = true
        playingTitle = ""
        currentItem = null
        mediaText = ""
        refresh()
    }

    fun say(message: String) {
        toast = message
        refresh()
    }

    fun stateText(): String = when (val s = state) {
        is PlaybackState.Idle -> "空闲"
        is PlaybackState.Starting -> "启动中（第 " + s.attempt + " 次）"
        is PlaybackState.Playing -> "播放中"
        is PlaybackState.Switching -> "切台中"
        is PlaybackState.Error -> "错误：" + s.kind.userText
    }
}

/** 导入结果：成功给条目和说明，失败给能直接显示给用户的原因。 */
sealed interface ImportOutcome {
    data class Ok(val items: List<LibItem>, val note: String) : ImportOutcome
    data class Fail(val reason: String, val hops: List<String> = emptyList()) : ImportOutcome
}

/** 单集视频信息（core 的 ArchiveItem 只覆盖合集接口，这里补单集标题）。 */
class ViewInfoApi(private val http: tvrc.core.bili.HttpText) {

    data class Info(
        val title: String,
        val owner: String,
        val pages: Int,
        val durationSec: Long,
        val parts: List<LibItem> = emptyList(),
        val ugcMid: Long? = null,
        val ugcSeasonId: Long? = null,
        val ugcSeasonTitle: String = ""
    )

    fun account(mid: Long): List<LibItem> {
        val headers = RealBiliLiveApi.HEADERS
        val mlHeaders = headers + ("Referer" to "https://www.bilibili.com/medialist/play/$mid")
        val all = linkedMapOf<String, LibItem>()
        // 1. Primary: medialist type=1 cursor endpoint (no WBI, no HTTP 412, ps=100 first then ps=50)
        val mlResult = runCatching {
            var oid = 0L
            for (page in 1..200) {
                val ps = if (oid == 0L) 100 else 50
                val url = "https://api.bilibili.com/x/v2/medialist/resource/list?type=1&biz_id=$mid&oid=$oid&otype=2&ps=$ps&direction=false&desc=true&with_current=false"
                val root = Json.parse(http.get(url, mlHeaders, 12_000))
                check(root.field("code").longOrNull() == 0L) { "medialist endpoint rejected" }
                val data = root.field("data")
                val rows = data.field("media_list").arrOrNull().orEmpty()
                if (rows.isEmpty()) break
                val before = all.size
                rows.forEach { row ->
                    val bv = row.field("bv_id").strOrNull() ?: row.field("bvid").strOrNull() ?: return@forEach
                    all[bv] = LibItem("", ItemKind.VIDEO, row.field("title").strOrNull() ?: bv, bvid = bv)
                }
                val hasMore = (data.field("has_more") as? tvrc.core.json.JsonValue.Bool)?.value == true
                val lastOid = rows.last().field("id").longOrNull() ?: 0L
                if (!hasMore || lastOid == 0L || all.size == before) break
                oid = lastOid
            }
        }
        // 2. Fallback: WBI space archive search
        val signedResult = if (all.isEmpty()) runCatching {
            val nav = http.get("https://api.bilibili.com/x/web-interface/nav", headers, 12_000)
            val keys = tvrc.core.bili.WbiKeysParser.parse(nav) ?: error("WBI keys unavailable")
            for (page in 1..100) {
                val signed = tvrc.core.bili.WbiSigner.sign(mapOf("mid" to mid, "pn" to page, "ps" to 30,
                    "order" to "pubdate", "platform" to "web", "web_location" to "1550101"), keys.mixinKey, System.currentTimeMillis() / 1000)
                val root = Json.parse(http.get("https://api.bilibili.com/x/space/wbi/arc/search?" + signed.query + "&w_rid=" + signed.wRid, headers, 12_000))
                check(root.field("code").longOrNull() == 0L) { "WBI endpoint rejected" }
                val data = root.field("data")
                val rows = data.field("list").field("vlist").arrOrNull().orEmpty()
                if (rows.isEmpty()) break
                val before = all.size
                rows.forEach { row ->
                    val bv = row.field("bvid").strOrNull() ?: return@forEach
                    all[bv] = LibItem("", ItemKind.VIDEO, row.field("title").strOrNull() ?: bv, bvid = bv)
                }
                if (all.size == before || all.size >= (data.field("page").field("count").longOrNull() ?: Long.MAX_VALUE)) break
            }
        } else Result.success(Unit)
        // 3. Final fallback: legacy unsigned space search
        if (all.isEmpty()) {
            for (page in 1..100) {
                val url = "https://api.bilibili.com/x/space/arc/search?mid=$mid&pn=$page&ps=30&order=pubdate"
                val root = Json.parse(http.get(url, headers, 12_000))
                check(root.field("code").longOrNull() == 0L) {
                    "账号公开视频接口不可用（medialist: ${mlResult.exceptionOrNull()?.message ?: "无数据"}；WBI: ${signedResult.exceptionOrNull()?.message ?: "无视频数据"}）"
                }
                val data = root.field("data")
                val rows = data.field("list").field("vlist").arrOrNull().orEmpty()
                if (rows.isEmpty()) break
                val before = all.size
                rows.forEach { row ->
                    val bv = row.field("bvid").strOrNull() ?: return@forEach
                    all[bv] = LibItem("", ItemKind.VIDEO, row.field("title").strOrNull() ?: bv, bvid = bv)
                }
                if (all.size == before || all.size >= (data.field("page").field("count").longOrNull() ?: Long.MAX_VALUE)) break
            }
        }
        check(all.isNotEmpty()) { "账号没有可播放的公开视频" }
        return all.values.toList()
    }

    fun info(bvid: String): Info? {
        val url = "https://api.bilibili.com/x/web-interface/view?bvid=" + bvid
        val body = runCatching { http.get(url, RealBiliLiveApi.HEADERS, 12_000) }.getOrNull() ?: return null
        val root = runCatching { Json.parse(body) }.getOrNull() ?: return null
        val d = root.field("data") ?: return null
        val season = d.field("ugc_season")
        return Info(
            title = d.field("title").strOrNull() ?: bvid,
            owner = d.field("owner").field("name").strOrNull() ?: "",
            pages = d.field("videos").longOrNull()?.toInt() ?: 1,
            durationSec = d.field("duration").longOrNull() ?: 0L,
            parts = d.field("pages").arrOrNull().orEmpty().mapNotNull { part ->
                val cid = part.field("cid").longOrNull() ?: return@mapNotNull null
                LibItem(id = "", kind = ItemKind.VIDEO, bvid = bvid, cid = cid,
                    durationMs = (part.field("duration").longOrNull() ?: 0L) * 1000,
                    title = "P" + (part.field("page").longOrNull() ?: 1) + " " + (part.field("part").strOrNull() ?: bvid))
            },
            ugcMid = season.field("mid").longOrNull(),
            ugcSeasonId = season.field("id").longOrNull(),
            ugcSeasonTitle = season.field("title").strOrNull().orEmpty()
        )
    }

    fun medialist(mid: Long, listId: Long): List<LibItem> {
        val result = linkedMapOf<String, LibItem>()
        for (page in 1..75) {
            val url = "https://api.bilibili.com/x/v3/medialist/resource/list?biz=space&oid=$mid&otype=2&biz_id=$listId&ps=20&pn=$page&direction=false&desc=true&sort_field=2"
            val root = Json.parse(http.get(url, RealBiliLiveApi.HEADERS, 15_000))
            check(root.field("code").longOrNull() == 0L) { "收藏夹接口返回 ${root.field("code").longOrNull()}" }
            val data = root.field("data")
            val rows = (data.field("media_list").arrOrNull() ?: data.field("medias").arrOrNull()).orEmpty()
            if (rows.isEmpty()) break
            val before = result.size
            rows.forEach { row ->
                val arc = row.field("archive").takeIf { it.field("bvid").strOrNull() != null } ?: row
                val bv = arc.field("bvid").strOrNull() ?: return@forEach
                result[bv] = LibItem("", ItemKind.VIDEO, arc.field("title").strOrNull() ?: bv,
                    bvid = bv, durationMs = (arc.field("duration").longOrNull() ?: 0L) * 1000)
            }
            if (result.size == before || data.field("has_more").longOrNull() == 0L || rows.size < 20) break
        }
        check(result.isNotEmpty()) { "收藏夹没有可见视频，或接口返回空列表" }
        return result.values.toList()
    }
}

/**
 * 链接导入（R-01/R-02/R-05）：分享文案或网址 → 内容库条目。
 *
 * 分工：
 * - 短链展开与识别交给 core 的 [tvrc.core.bili.SourceExpander]（零 Android 依赖、有单测）；
 * - 「合集/系列到底是不是合集」必须问接口，不靠正则猜（K 裁决 F-16）；
 * - 任何一步失败都返回可读原因，绝不静默吞掉。
 */
class LinkImporter(
    private val expander: tvrc.core.bili.SourceExpander,
    private val liveApi: BiliLiveApi,
    private val archive: tvrc.core.bili.BiliArchiveApi,
    private val viewApi: ViewInfoApi
) {

    fun import(raw: String): ImportOutcome {
        val url = tvrc.core.bili.ShareText.extractUrls(raw).firstOrNull()
        val direct = url?.let(WebVideo::directMedia)
        if (url != null && direct != null) {
            val id = java.util.UUID.nameUUIDFromBytes(url.toByteArray(Charsets.UTF_8))
            val title = direct.path.substringAfterLast('/').ifBlank { direct.host }
            return ImportOutcome.Ok(listOf(LibItem("web-$id", ItemKind.VIDEO, title,
                subtitle = "视频直链", sourceUrl = url)), "已导入视频")
        }
        if (url != null && WebVideo.site(url) != null) {
            return ImportOutcome.Fail("暂不支持播放此网页，请提供视频直链")
        }
        val exp = expander.expand(raw)
        val src = exp.source
        return when (src) {
            is tvrc.core.bili.Source.LiveRoom -> {
                val info = runCatching { liveApi.roomInfo(src.roomId) }.getOrNull()
                val title = info?.title?.takeIf { it.isNotBlank() } ?: ("直播间 " + src.roomId)
                val sub = when {
                    info == null -> "已导入，开播状态未知"
                    info.live -> "直播中 · 人气 " + info.online
                    else -> "未开播"
                }
                ImportOutcome.Ok(
                    listOf(
                        LibItem(
                            id = "", kind = ItemKind.LIVE, title = title, subtitle = sub,
                            roomId = src.roomId, sourceUrl = raw.trim()
                        )
                    ),
                    exp.note + " · " + sub
                )
            }

            is tvrc.core.bili.Source.Video -> {
                val info = runCatching { viewApi.info(src.bvid) }.getOrNull()
                    ?: return ImportOutcome.Fail("无法读取视频标题和分 P 列表，请检查网络后重新导入", exp.hops)
                val ugcEpisodes = if (info.ugcMid != null && info.ugcSeasonId != null) {
                    runCatching { archive.seasonAll(info.ugcMid, info.ugcSeasonId) }.getOrDefault(emptyList())
                } else emptyList()
                val episodeItems = when {
                    ugcEpisodes.isNotEmpty() -> ugcEpisodes.map {
                        LibItem("", ItemKind.VIDEO, it.title, bvid = it.bvid, durationMs = it.durationSec * 1000)
                    }
                    info.parts.size > 1 -> info.parts
                    else -> emptyList()
                }
                val isCollection = episodeItems.size > 1
                ImportOutcome.Ok(
                    listOf(
                        LibItem(
                            id = "", kind = if (isCollection) ItemKind.SERIES else ItemKind.VIDEO,
                            episodes = episodeItems,
                            title = info.ugcSeasonTitle.takeIf { it.isNotBlank() } ?: info.title,
                            subtitle = listOfNotNull(
                                info.owner.takeIf { it.isNotBlank() },
                                if (isCollection) "合集共 ${episodeItems.size} 集"
                                else if (info.pages > 1) "共 ${info.pages} P" else null,
                                src.bvid
                            ).joinToString(" · "),
                            durationMs = info.durationSec * 1000,
                            mid = info.ugcMid,
                            listId = info.ugcSeasonId,
                            bvid = src.bvid, sourceUrl = raw.trim()
                        )
                    ),
                    if (isCollection) "已展开 ${episodeItems.size} 集 · ${exp.note}" else exp.note
                )
            }

            is tvrc.core.bili.Source.Series -> {
                val page = runCatching { archive.seriesAll(src.mid, src.listId).ifEmpty { archive.seasonAll(src.mid, src.listId) } }.recoverCatching { archive.seasonAll(src.mid, src.listId) }
                val items = page.getOrNull()
                if (items.isNullOrEmpty()) {
                    ImportOutcome.Fail("合集 " + src.listId + " 没有拿到任何稿件（" + (page.exceptionOrNull()?.message ?: "接口返回空") + "）", exp.hops)
                } else {
                    ImportOutcome.Ok(
                        listOf(
                            LibItem(
                                id = "", kind = ItemKind.SERIES,
                                title = "合集 " + src.listId + "（" + items.size + " 集）",
                                subtitle = items.first().title + " 等",
                                bvids = items.map { it.bvid },
                                episodes = items.map { LibItem(id = "", kind = ItemKind.VIDEO, bvid = it.bvid, title = it.title, durationMs = it.durationSec * 1000) },
                                mid = src.mid, listId = src.listId, sourceUrl = raw.trim()
                            )
                        ),
                        "已展开 " + items.size + " 集"
                    )
                }
            }

            is tvrc.core.bili.Source.Season -> {
                val page = runCatching { archive.seasonAll(src.mid, src.seasonId) }
                val items = page.getOrNull()
                if (items.isNullOrEmpty()) {
                    ImportOutcome.Fail("系列 " + src.seasonId + " 没有拿到任何稿件（" + (page.exceptionOrNull()?.message ?: "接口返回空") + "）", exp.hops)
                } else {
                    ImportOutcome.Ok(
                        listOf(
                            LibItem(
                                id = "", kind = ItemKind.SERIES,
                                title = "系列 " + src.seasonId + "（" + items.size + " 集）",
                                subtitle = items.first().title + " 等",
                                bvids = items.map { it.bvid },
                                episodes = items.map { LibItem(id = "", kind = ItemKind.VIDEO, bvid = it.bvid, title = it.title, durationMs = it.durationSec * 1000) },
                                mid = src.mid, listId = src.seasonId, sourceUrl = raw.trim()
                            )
                        ),
                        "已展开 " + items.size + " 集"
                    )
                }
            }

            is tvrc.core.bili.Source.Medialist -> {
                val page = runCatching { viewApi.medialist(src.mid, src.listId) }
                val items = page.getOrNull()
                if (items.isNullOrEmpty()) {
                    ImportOutcome.Fail("收藏夹 ${src.listId} 没有拿到视频（${page.exceptionOrNull()?.message ?: "接口返回空"}）", exp.hops)
                } else {
                    ImportOutcome.Ok(listOf(LibItem(
                        id = "", kind = ItemKind.SERIES, title = "收藏夹 ${src.listId}（${items.size} 个视频）",
                        subtitle = "已读取并按收藏顺序排列", mid = src.mid, listId = src.listId,
                        sourceUrl = raw.trim(), episodes = items, bvids = items.mapNotNull { it.bvid }
                    )), "已导入收藏夹 ${items.size} 个视频")
                }
            }

            is tvrc.core.bili.Source.Up ->
                ImportOutcome.Fail("暂不支持导入 B 站账号空间，请分享单条视频或合集", exp.hops)

            is tvrc.core.bili.Source.ShortLink ->
                ImportOutcome.Fail(exp.note + "；可以把手机分享里的完整网址复制过来", exp.hops)

            tvrc.core.bili.Source.Unknown ->
                ImportOutcome.Fail("没认出这个输入：支持房间号 / live.bilibili.com 网址 / BV 号 / 合集链接 / b23.tv 短链")
        }
    }
}

/**
 * 前台服务（R-03/R-07/R-08 的承载者）：
 * - 持有 [AppGraph]（媒体代理 + 播放状态机 + 看门狗）；
 * - 跑节目单定时器与开播监控轮询；
 * - 通知栏常驻，手机息屏也不被系统掐掉。
 */
class PlaybackService : Service() {

    companion object {
        const val CH_PLAY = "tvrc-play"
        const val CH_LIVE = "tvrc-live"
        const val NOTIF_ID = 1001
        const val LIVE_NOTIF_BASE = 2000

        const val ACTION_PLAY_ITEM = "tvrc.action.PLAY_ITEM"
        const val ACTION_PLAY_ROOM = "tvrc.action.PLAY_ROOM"
        const val ACTION_PLAY_PLAYLIST = "tvrc.action.PLAY_PLAYLIST"
        const val ACTION_STOP = "tvrc.action.STOP"
        const val ACTION_POLL = "tvrc.action.POLL"
        const val EXTRA_ITEM = "itemId"
        const val EXTRA_ROOM = "roomId"
        const val EXTRA_ITEM_IDS = "itemIds"
        const val EXTRA_REASON = "reason"
        const val EXTRA_REPEAT = "repeat"

        fun playItem(ctx: Context, itemId: String, reason: String = "manual") {
            val i = Intent(ctx, PlaybackService::class.java).apply {
                action = ACTION_PLAY_ITEM
                putExtra(EXTRA_ITEM, itemId)
                putExtra(EXTRA_REASON, reason)
            }
            start(ctx, i)
        }

        /** 按传入顺序播放多个内容库条目（合集在服务里展开为每一集）。 */
        fun playPlaylist(ctx: Context, itemIds: List<String>, reason: String = "manual", repeat: Boolean = false) {
            val i = Intent(ctx, PlaybackService::class.java).apply {
                action = ACTION_PLAY_PLAYLIST
                putStringArrayListExtra(EXTRA_ITEM_IDS, ArrayList(itemIds))
                putExtra(EXTRA_REPEAT, repeat)
                putExtra(EXTRA_REASON, reason)
            }
            start(ctx, i)
        }

        fun playRoom(ctx: Context, roomId: Long, reason: String = "manual") {
            val i = Intent(ctx, PlaybackService::class.java).apply {
                action = ACTION_PLAY_ROOM
                putExtra(EXTRA_ROOM, roomId)
                putExtra(EXTRA_REASON, reason)
            }
            start(ctx, i)
        }

        fun stopPlayback(ctx: Context) {
            start(ctx, Intent(ctx, PlaybackService::class.java).apply { action = ACTION_STOP })
        }

        fun ensureRunning(ctx: Context) {
            start(ctx, Intent(ctx, PlaybackService::class.java).apply { action = ACTION_POLL })
        }

        private fun start(ctx: Context, intent: Intent) {
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(intent) else ctx.startService(intent)
        }
    }

    private lateinit var store: Store
    private var graph: AppGraph? = null
    @Volatile
    private var transport: AdbTransport? = null
    @Volatile
    private var transportTarget: Pair<String, Int>? = null

    /** 借用同一目标的串行传输层；不得因自检再建一个竞争 ADB 连接。 */
    internal fun activeAdbShell(cfg: AppConfig): ((String, Long) -> tvrc.core.adb.ShellResult)? {
        val current = transport ?: return null
        if (transportTarget != (cfg.tvHost to cfg.tvPort)) return null
        return { command, timeoutMs -> current.shell(command, timeoutMs) }
    }

    internal fun playlistSnapshot(): Triple<List<LibItem>, Int, Boolean> = synchronized(playbackCommit) {
        Triple(playlistQueue, playlistIndex, playlistRepeat)
    }

    internal fun setPlaylistRepeat(repeat: Boolean) = synchronized(playbackCommit) {
        playlistRepeat = repeat
        store.playback.setRepeat(repeat)
        Ctl.refresh()
    }

    internal fun jumpPlaylist(index: Int): Boolean {
        val hasQueue = synchronized(playbackCommit) {
            if (playlistQueue.isEmpty()) return false
            playlistIndex = index.coerceIn(0, playlistQueue.lastIndex)
            true
        }
        if (hasQueue) launchPlaylistItem(playbackRequests.next())
        return hasQueue
    }

    internal fun stepPlaylist(delta: Int): Boolean {
        val hasQueue = synchronized(playbackCommit) {
            if (playlistQueue.isEmpty()) return false
            var next = playlistIndex + delta
            if (next >= playlistQueue.size) next = if (playlistRepeat || playlistQueue.size > 1) 0 else return false
            if (next < 0) next = playlistQueue.lastIndex
            playlistIndex = next
            true
        }
        if (hasQueue) launchPlaylistItem(playbackRequests.next())
        return hasQueue
    }

    internal fun triggerMonitorCheckNow(): Pair<Int, Int> {
        val count = store.monitors().count { it.enabled }
        monitorNextAt = 0L
        Ctl.bg { pollMonitors() }
        return count to 0
    }
    private val playbackRequests = PlaybackRequestGate()
    private val playbackCommit = Any()
    private var lastNetworkSignature: String? = null
    @Volatile
    private var probeRunning = false
    private var tvProbeFailures = 0
    private var tvProbeSamples = 0
    private var tv: TvController? = null
    private var handler: Handler? = null
    private val io = Executors.newFixedThreadPool(3)
    private val mediaTraceWriter = PlaybackTraceWriter()
    @Volatile private var mediaEnvironment = "手机前后台与屏幕状态尚未采样"
    @Volatile private var mediaGraphToken: Any? = null
    /** 播放期间保活：息屏后不让 CPU 休眠，也不让 Wi-Fi 降速，避免投屏卡顿。 */
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    @Volatile
    private var startedGraph = false

    // ---- 顺序播放（节目单多选 / 立即顺序播放）----
    @Volatile
    private var playlistQueue: List<LibItem> = emptyList()
    @Volatile
    private var playlistIndex = 0
    @Volatile private var playlistGeneration = -1L
    @Volatile
    private var playlistReason = "manual"
    @Volatile private var playlistRepeat = false
    @Volatile private var activeVideo: LibItem? = null
    private var incompleteRetries = 0
    private var lastPositionMs = 0L
    private var lastDurationMs = 0L
    @Volatile private var automaticNextAt = System.currentTimeMillis() + 10_000L
    @Volatile private var automaticRunning = false
    @Volatile
    private var playlistLaunchAt = 0L
    @Volatile
    private var playlistSawPlaying = false
    @Volatile
    private var playlistSawMediaSession = false
    @Volatile
    private var playlistObservedPosition = false
    private data class VideoFailure(val generation: Long, val requestId: Long)
    @Volatile private var videoFailure: VideoFailure? = null
    @Volatile private var videoRecoveryExhausted = false
    private var videoStoppedSamples = 0
    @Volatile
    private var playlistNotPlaying = 0

    private var monitorNextAt = 0L
    private var scheduleNextAt = 0L
    private var backoffMs = 0L
    private var lastTvConnected = false
    private var lastTvPlaying = false
    private var lastTracedPlayback = ""
    private var currentPlaybackStartedAt = 0L
    private val fmt = SimpleDateFormat("MM-dd HH:mm", Locale.CHINA)

    override fun onCreate() {
        super.onCreate()
        store = Ctl.store ?: Store(this).also { Ctl.store = it }
        Ctl.service = this
        createChannels()
        startForegroundCompat(buildNotification("服务已启动"))
        handler = Handler(Looper.getMainLooper())
        handler?.postDelayed({ tick() }, 1_000L)
        Ctl.bg { probeTv() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PLAY_ITEM -> intent.getStringExtra(EXTRA_ITEM)?.let { id ->
                val reason = intent.getStringExtra(EXTRA_REASON) ?: "manual"
                playItem(id, reason)
            }

            ACTION_PLAY_ROOM -> {
                val room = intent.getLongExtra(EXTRA_ROOM, 0L)
                val reason = intent.getStringExtra(EXTRA_REASON) ?: "manual"
                if (room > 0) playRoom(room, reason)
            }

            ACTION_PLAY_PLAYLIST -> {
                val ids = intent.getStringArrayListExtra(EXTRA_ITEM_IDS).orEmpty()
                val reason = intent.getStringExtra(EXTRA_REASON) ?: "manual"
                val ticket = playbackRequests.next()
                if (reason == "manual" || reason == "schedule") {
                    Ctl.onExplicitPlay()
                    store.playback.stopped = false
                }
                val repeat = intent.getBooleanExtra(EXTRA_REPEAT, false)
                if (ids.isNotEmpty()) Ctl.bg { startPlaylist(ids, reason, ticket, repeat) }
            }

            ACTION_POLL -> {
                monitorPollAt = 0L
                automaticNextAt = 0L
            }
            ACTION_STOP -> stopPlayback()
            else -> Unit
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        playbackRequests.next()
        activeLive = null
        handler?.removeCallbacksAndMessages(null)
        handler = null
        runCatching { graph?.close() }
        graph = null
        startedGraph = false
        runCatching { transport?.close() }
        transport = null
        releasePlaybackLocks(force = true)
        mediaGraphToken = null
        mediaTraceWriter.close()
        io.shutdownNow()
        if (Ctl.service === this) Ctl.service = null
        super.onDestroy()
    }

    private fun acquirePlaybackLocks() {
        runCatching {
            val pm = getSystemService(POWER_SERVICE) as PowerManager
            if (wakeLock == null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tvrc:playback")
                    .apply { setReferenceCounted(false) }
            }
            if (wakeLock?.isHeld != true) wakeLock?.acquire()
        }
        runCatching {
            val wm = applicationContext.getSystemService(WIFI_SERVICE) as WifiManager
            if (wifiLock == null) {
                val mode = if (Build.VERSION.SDK_INT >= 29) {
                    @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm.createWifiLock(mode, "tvrc:wifi")
                    .apply { setReferenceCounted(false) }
            }
            if (wifiLock?.isHeld != true) wifiLock?.acquire()
        }
    }

    private fun releasePlaybackLocks(force: Boolean = false) {
        if (!force && (store.schedules().any { it.enabled } || (store.monitorEnabled && store.monitors().any { it.enabled }))) {
            acquirePlaybackLocks()
            return
        }
        runCatching { if (wakeLock?.isHeld == true) wakeLock?.release() }
        runCatching { if (wifiLock?.isHeld == true) wifiLock?.release() }
    }

    // ---- 播放 ----

    private fun playItem(itemId: String, reason: String) {
        val item = store.item(itemId)
        if (item == null) {
            Ctl.say("内容库里找不到这条（可能已删除）")
            store.log("play", "找不到条目 " + itemId)
            store.trace(
                "播放", "准备", TraceStatus.ERROR, "内容库里找不到目标",
                "条目 ID：" + itemId + "，触发来源：" + reasonLabel(reason)
            )
            return
        }
        if (item.isWebPage) {
            Ctl.say("暂不支持播放此网页")
            return
        }
        val requestTicket = playbackRequests.next()
        if (reason == "manual") store.playback.stopped = false
        clearPlaylist("手动播放其他内容")
        if (item.kind != ItemKind.LIVE) {
            if (reason == "manual") Ctl.onExplicitPlay()
            startPlaylist(listOf(item.id), reason, requestTicket)
            return
        }
        val ticket = requestTicket
        if (reason == "manual") Ctl.onExplicitPlay()
        Ctl.bg { startItem(item, reason, ticket) }
    }

    private fun playRoom(roomId: Long, reason: String) {
        if (reason == "monitor") {
            val ticket = playbackRequests.snapshot()
            Ctl.bg { prepareGrab(roomId, ticket, automatic = false) }
            return
        }
        if (reason == "manual") store.playback.stopped = false
        activeVideo = null
        store.playback.clearQueue()
        clearPlaylist("手动播放直播")
        val item = store.items().firstOrNull { it.kind == ItemKind.LIVE && it.roomId == roomId }
            ?: LibItem(id = "", kind = ItemKind.LIVE, title = "直播间 " + roomId, roomId = roomId)
        val ticket = playbackRequests.next()
        if (reason == "manual") Ctl.onExplicitPlay()
        Ctl.bg { startItem(item, reason, ticket) }
    }

    // ---- 顺序播放 ----

    /**
     * 把内容库条目按选择顺序展开成「单条视频队列」：
     * 合集展开为每一集，直播跳过（顺序播放只排视频）。之后每条单独起播，
     * 由探针确认「播完/进程退出」再切下一条，而不是按时长盲切。
     */
    private fun startPlaylist(itemIds: List<String>, reason: String, ticket: Long = playbackRequests.next(), repeat: Boolean = false) {
        val queue = ArrayList<LibItem>()
        var skippedLive = 0
        var skippedEmpty = 0
        for (id in itemIds) {
            val item = store.item(id) ?: continue
            if (item.isWebPage) continue
            if (item.isCollection) {
                val parts = item.playableItems()
                if (parts.isEmpty()) skippedEmpty++ else queue.addAll(parts)
                continue
            }
            when (item.kind) {
                ItemKind.VIDEO -> queue += item
                ItemKind.SERIES -> {
                    val parts = item.playableItems()
                    if (parts.isEmpty()) skippedEmpty++ else queue.addAll(parts)
                }
                ItemKind.LIVE -> skippedLive++
            }
        }
        if (skippedLive > 0) {
            store.log("playlist", "跳过 " + skippedLive + " 个直播条目（顺序播放只排视频）")
            Ctl.say("顺序播放只排视频，已跳过 " + skippedLive + " 个直播")
        }
        if (skippedEmpty > 0) store.log("playlist", "跳过 " + skippedEmpty + " 个空合集")
        if (queue.isEmpty()) {
            Ctl.say("没有可顺序播放的视频")
            store.trace("节目单", "顺序播放", TraceStatus.ERROR, "没有可顺序播放的视频", "")
            return
        }
        if (!playbackRequests.isCurrent(ticket)) return
        playlistGeneration = ticket
        playlistQueue = queue
        playlistIndex = 0
        playlistReason = reason
        playlistRepeat = repeat
        incompleteRetries = 0
        videoRecoveryExhausted = false
        playlistSawPlaying = false
        playlistSawMediaSession = false
        playlistObservedPosition = false
        playlistNotPlaying = 0
        store.log("playlist", "开始顺序播放：" + queue.size + " 项（" + reasonLabel(reason) + "）")
        store.trace(
            "节目单", "顺序播放", TraceStatus.INFO,
            "开始顺序播放 " + queue.size + " 项",
            queue.take(20).joinToString("\n") { "· " + it.title }
        )
        launchPlaylistItem(ticket)
    }

    private fun launchPlaylistItem(ticket: Long? = null) {
        val activeTicket = ticket ?: playbackRequests.nextIfCurrent(playlistGeneration) ?: return
        if (!playbackRequests.isCurrent(activeTicket)) return
        playlistGeneration = activeTicket
        val index = playlistIndex
        val item = playlistQueue.getOrNull(index) ?: return
        val remainingQueue = playlistQueue.drop(index) + (if (playlistRepeat) playlistQueue.take(index) else emptyList())
        store.playback.saveQueue(remainingQueue.take(200), playlistRepeat, playlistReason)
        lastPositionMs = store.playback.position(item)
        lastDurationMs = item.durationMs
        latestMediaRequest = -1L
        videoFailure = null
        videoStoppedSamples = 0
        playlistLaunchAt = System.currentTimeMillis()
        playlistSawPlaying = false
        playlistSawMediaSession = false
        playlistObservedPosition = false
        playlistNotPlaying = 0
        store.log("playlist", "第 " + (index + 1) + "/" + playlistQueue.size + " 项：" + item.title)
        Ctl.bg { startItem(item, playlistReason, activeTicket) }
    }

    /**
     * 探针驱动：确认真的开始播过一次后，连续几次看到「已停止/进程退出」才切下一条。
     * 暂停（state=2）、缓冲（state=6）不算结束，避免用户按暂停时被自动跳过。
     */
    private fun maybeAdvancePlaylist(status: TvStatus, connected: Boolean) {
        if (playlistQueue.isEmpty() || videoRecoveryExhausted) return
        if (!connected || !playbackRequests.isCurrent(playlistGeneration) || Ctl.userStopped || store.playback.stopped) {
            videoStoppedSamples = 0
            return
        }
        val failure = videoFailure
        if (failure != null && failure.generation == playlistGeneration && failure.requestId == latestMediaRequest) {
            val stopped = VideoRelayRecovery.mayCountStoppedSample(
                connected, status, playbackRequests.isCurrent(failure.generation), Ctl.userStopped,
                store.playback.autoResume, lastPositionMs.takeIf { it > 0L }
            )
            videoStoppedSamples = if (stopped) videoStoppedSamples + 1 else 0
            if (videoStoppedSamples >= VideoRelayRecovery.CONFIRMATIONS && failure == videoFailure &&
                failure.requestId == latestMediaRequest) retryCurrentVideo("媒体连接已失败，电视恢复可达且播放器未运行")
            // Never mark a broken stream as finished and skip it.
            return
        }
        videoStoppedSamples = 0
        val now = System.currentTimeMillis()
        if (status.playing) {
            playlistSawPlaying = true
            if (status.state != null) playlistSawMediaSession = true
            playlistNotPlaying = 0
            return
        }
        if (!playlistSawPlaying) {
            if (!status.alive && now - playlistLaunchAt >= PLAYLIST_START_TIMEOUT_MS) {
                store.trace("节目单", "起播失败", TraceStatus.ERROR, "播放器未能启动，已停止队列", "当前项目：" + playlistQueue.getOrNull(playlistIndex)?.title)
                clearPlaylist("起播失败")
                Ctl.say("节目单起播失败，请检查电视后重试")
            }
            return
        }
        when (status.state) {
            2, 4, 5, 6 -> { // 暂停 / 快进 / 快退 / 缓冲
                playlistSawMediaSession = true
                playlistNotPlaying = 0
                return
            }
        }
        val sessionGoneAfterPlaying = playlistSawMediaSession && status.state == null
        val ended = !status.alive || status.state == 1 || sessionGoneAfterPlaying
        if (!ended) {
            playlistNotPlaying = 0
            return
        }
        playlistNotPlaying++
        if (playlistNotPlaying >= PLAYLIST_END_PROBES) {
            val premature = store.playback.autoResume &&
                playlistObservedPosition &&
                lastPositionMs > 0L &&
                lastDurationMs > 0L &&
                lastPositionMs + 20_000L < lastDurationMs
            if (premature) {
                retryCurrentVideo("视频在已确认的播放进度处提前结束")
            } else {
                incompleteRetries = 0
                advancePlaylist("播放结束")
            }
        }
    }

    private fun retryCurrentVideo(reason: String) {
        if (!playbackRequests.isCurrent(playlistGeneration) || Ctl.userStopped || store.playback.stopped) return
        if (incompleteRetries >= VideoRelayRecovery.MAX_RETRIES) {
            videoRecoveryExhausted = true
            store.trace("恢复", "视频中断", TraceStatus.WARNING, "停止自动重试，已保留视频和断点", reason)
            Ctl.say("视频连续中断，已保留断点，请检查电视后重新播放")
            return
        }
        ++incompleteRetries
        store.trace("恢复", "视频中断", TraceStatus.WARNING, "从断点尝试续播（第 $incompleteRetries 次）", reason)
        launchPlaylistItem()
    }

    private fun advancePlaylist(why: String) {
        if (playlistQueue.isEmpty()) return
        val finished = playlistQueue.getOrNull(playlistIndex)
        if (finished != null) store.playback.savePosition(finished, 0L)
        if (finished != null) store.log("playlist", "完成：" + finished.title + "（" + why + "）")
        playlistIndex++
        if (playlistIndex >= playlistQueue.size) {
            if (playlistRepeat) {
                playlistIndex = 0
                launchPlaylistItem()
                return
            }
            val total = playlistQueue.size
            activeVideo = null
            store.playback.clearQueue()
            clearPlaylist("全部播放完毕")
            releasePlaybackLocks()
            store.log("playlist", "全部 " + total + " 项播放完毕")
            store.trace("节目单", "顺序播放", TraceStatus.SUCCESS, "全部 " + total + " 项播放完毕", "")
            Ctl.say("顺序播放完成（" + total + " 项）")
        } else {
            launchPlaylistItem()
        }
    }

    private fun clearPlaylist(reason: String) {
        if (playlistQueue.isEmpty()) return
        store.log("playlist", "顺序播放已结束：" + reason)
        playlistQueue = emptyList()
        playlistGeneration = -1L
        playlistIndex = 0
        latestMediaRequest = -1L
        videoFailure = null
        videoStoppedSamples = 0
        playlistSawPlaying = false
        playlistSawMediaSession = false
        playlistObservedPosition = false
        playlistNotPlaying = 0
    }

    private fun startItem(item: LibItem, reason: String, ticket: Long, prepared: FlvStream? = null) {
        if (!playbackRequests.isCurrent(ticket)) return
        val startedAt = System.currentTimeMillis()
        store.trace(
            "播放", "请求", TraceStatus.INFO, reasonLabel(reason) + "播放请求已收到",
            diagnosticItem(item)
        )
        val cfg = store.config()
        if (cfg.tvHost.isBlank()) {
            Ctl.say("还没填电视地址：先去「设备」页做完向导")
            store.log("error", "电视地址为空，无法播放")
            store.trace(
                "播放", "准备", TraceStatus.ERROR, "电视地址为空，无法播放",
                diagnosticItem(item), System.currentTimeMillis() - startedAt
            )
            return
        }
        val session = try {
            buildSession(item, cfg, prepared)
        } catch (e: Exception) {
            if (!playbackRequests.isCurrent(ticket)) return
            Ctl.say(e.message ?: "内容不可播放")
            store.log("error", "构建播放会话失败：" + (e.message ?: ""))
            store.trace(
                "播放", "构建会话", TraceStatus.ERROR, e.message ?: "内容不可播放",
                diagnosticItem(item) + "\n异常类型：" + e.javaClass.name,
                System.currentTimeMillis() - startedAt
            )
            return
        }
        if (session == null) return
        store.trace(
            "播放", "会话创建", TraceStatus.SUCCESS, "播放会话已创建",
            diagnosticItem(item) + "\n模式：" + session.mode +
                "\n目标：" + session.items.joinToString("\n", transform = WebVideo::redact) +
                "\n切换间隔：" + session.effectiveSwitchSeconds + " 秒" +
                "\n电视：" + cfg.tvAddress + "，播放器：" + cfg.mpvActivity,
            System.currentTimeMillis() - startedAt
        )
        synchronized(playbackCommit) {
        if (!playbackRequests.isCurrent(ticket)) {
            store.trace("播放", "取消过期请求", TraceStatus.INFO, "较早的准备结果已取消，不再拉起电视")
            return
        }
        currentPlaybackStartedAt = startedAt
        if (reason == "monitor") {
            Ctl.onExplicitPlay()
            store.playback.stopped = false
            clearPlaylist("开播监控抢播")
        }
        activeLive = item.roomId?.takeIf { item.kind == ItemKind.LIVE }?.let {
            if (reason != "recovery") liveRecoveryCount = 0
            LivePlayback(it, ticket, System.currentTimeMillis())
        }
        store.log("play", reasonLabel(reason) + "播放请求：" + item.title)
        activeVideo = item.takeIf { it.kind == ItemKind.VIDEO }
        if (item.kind == ItemKind.LIVE) store.playback.clearQueue()
        Ctl.onPlaying(item)
        store.touchPlayed(item.id)
        store.trace(
            "播放", "提交", TraceStatus.INFO, "正在启动代理并等待电视回执",
            "代理端口：" + (if (cfg.port > 0) cfg.port else 8100) +
                "，本机地址：" + cfg.publicHost.ifBlank { LanAddress.localIpv4() }
        )
        playSession(session, prepared)
        updateNotification(Ctl.stateText() + " · " + item.title)
        }
    }

    /** 直播先查开播状态（R-02：未开播要给明确提示，不能拉起一个死流）。 */
    private fun buildSession(item: LibItem, cfg: AppConfig, prepared: FlvStream? = null): Session? {
        val host = cfg.publicHost.ifBlank { LanAddress.localIpv4() }
        val port = if (cfg.port > 0) cfg.port else 8100
        return when (item.kind) {
            ItemKind.LIVE -> {
                val roomId = item.roomId ?: run {
                    Ctl.say("这条直播没有房间号")
                    store.trace("播放", "直播检查", TraceStatus.ERROR, "直播条目没有房间号", diagnosticItem(item))
                    return null
                }
                val session = Session(
                    rooms = listOf("http://$host:$port/live?room=$roomId"),
                    switchSeconds = tvrc.core.MAX_SWITCH_SECONDS,
                    mode = Mode.SINGLE
                )
                if (prepared?.roomId == roomId) return session
                val infoResult = runCatching { liveApi().roomInfo(roomId) }
                val info = infoResult.getOrNull()
                if (infoResult.isFailure) {
                    val error = infoResult.exceptionOrNull()
                    store.trace(
                        "播放", "直播检查", TraceStatus.WARNING, "无法查询开播状态，继续尝试播放",
                        "房间：" + roomId + "\n异常：" + (error?.message ?: error?.javaClass?.name ?: "未知错误")
                    )
                } else if (info != null && !info.live) {
                    Ctl.say("「" + item.title + "」未开播，等开播后再试")
                    store.log("monitor", "房间 " + roomId + " 未开播，已跳过")
                    store.trace(
                        "播放", "直播检查", TraceStatus.WARNING, "直播间当前未开播，已跳过",
                        diagnosticItem(item)
                    )
                    return null
                } else if (info != null) {
                    store.trace(
                        "播放", "直播检查", TraceStatus.SUCCESS, "直播间正在开播",
                        "房间：" + roomId + "\n标题：" + info.title +
                            (if (info.online > 0) "\n人气：" + info.online else "")
                    )
                }
                session
            }

            ItemKind.VIDEO -> {
                if (item.sourceUrl.startsWith("${TvLocalMedia.scheme}://")) {
                    val file = TvLocalMedia.playbackUrl(item.sourceUrl, cfg) ?: run {
                        Ctl.say("这条文件属于另一台电视，请切回原电视")
                        return null
                    }
                    return Session(videos = listOf(file), switchSeconds = tvrc.core.MAX_SWITCH_SECONDS, mode = Mode.VIDEO)
                }
                if (item.bvid == null && WebVideo.directMedia(item.sourceUrl) != null) {
                    return Session(videos = listOf(item.sourceUrl),
                        switchSeconds = tvrc.core.MAX_SWITCH_SECONDS, mode = Mode.VIDEO)
                }
                val bvid = item.bvid ?: run {
                    Ctl.say("这条视频没有 BV 号")
                    store.trace("播放", "视频检查", TraceStatus.ERROR, "视频条目没有 BV 号", diagnosticItem(item))
                    return null
                }
                store.trace(
                    "播放", "视频检查", TraceStatus.SUCCESS, "视频目标有效",
                    "BV：" + bvid + "\n标题：" + item.title
                )
                Session(
                    videos = listOf(VideoTargets.target(bvid, host, port) + (item.cid?.let { "&cid=" + it } ?: "")),
                    switchSeconds = tvrc.core.MAX_SWITCH_SECONDS,
                    mode = Mode.VIDEO
                )
            }

            ItemKind.SERIES -> {
                if (item.bvids.isEmpty()) {
                    Ctl.say("合集是空的，请重新导入")
                    store.trace("播放", "合集检查", TraceStatus.ERROR, "合集没有可播放的剧集", diagnosticItem(item))
                    return null
                }
                Session(
                    videos = item.bvids.map { VideoTargets.target(it, host, port) },
                    switchSeconds = cfg.switchSeconds.toLong(),
                    mode = Mode.VIDEO
                )
            }
        }
    }

    private fun playSession(session: Session, prepared: FlvStream?) {
        val cfg = store.config()
        acquirePlaybackLocks()
        if (!startedGraph || graph == null) {
            val g = buildGraph(cfg, session)
            prepared?.let(g::primeLiveStream)
            graph = g
            startedGraph = true
            val bound = runCatching { g.start() }.getOrElse { e ->
                Ctl.say("代理启动失败：" + (e.message ?: "端口被占用？"))
                store.log("error", "代理启动失败：" + (e.message ?: ""))
                store.trace(
                    "播放", "代理启动", TraceStatus.ERROR, "代理或播放引擎启动失败",
                    "端口：" + cfg.port + "\n异常：" + e.javaClass.name + ": " + (e.message ?: "未知错误")
                )
                startedGraph = false
                return
            }
            Ctl.onStatusChanged(bound, Ctl.tvAlive, Ctl.tvPlaying)
            store.log("app", "代理已启动 :" + bound)
            store.trace(
                "播放", "代理启动", TraceStatus.SUCCESS, "媒体代理已启动",
                "监听端口：" + bound + "\n本机地址：" +
                    cfg.publicHost.ifBlank { LanAddress.localIpv4() }
            )
        } else {
            prepared?.let { graph?.primeLiveStream(it) }
            graph?.engine?.start(session)
        }
    }

    private fun buildGraph(cfg: AppConfig, initial: Session): AppGraph {
        val keyStore = AdbKeyStore(store.keyDir, "adbkey")
        val t = AdbTransport(
            clientFactory = { DadbClient(cfg.tvHost, cfg.tvPort, keyStore) },
            keyStore = keyStore,
            defaultTimeoutMs = 25_000
        )
        transportTarget = cfg.tvHost to cfg.tvPort
        transport = t
        val controller = AdbTvController(
            transport = t,
            mpvPackage = cfg.mpvPkg,
            mpvComponent = cfg.mpvActivity,
            mediaSession = AdbMediaSessionSource(t),
            onPlayerStoppedForLaunch = {
                // 唤醒或停止命令失败时，原直播连接仍然可用。
                if (transport === t) graph?.server?.cancelMediaRequests()
            },
            resumePosition = { target ->
                activeVideo?.takeIf { item ->
                    val bv = item.bvid ?: return@takeIf false
                    target.contains("bvid=" + bv) && (item.cid == null || target.contains("cid=" + item.cid))
                }?.let { store.playback.position(it) } ?: 0L
            }
        )
        tv = controller
        // 代理白名单要覆盖「内容库里的所有直播间」，否则播库里的房间会被 400 挡住
        val allowedRooms = (cfg.rooms + store.items().mapNotNull { if (it.kind == ItemKind.LIVE) it.roomId else null })
            .distinct()
        val effective = cfg.copy(
            rooms = allowedRooms,
            publicHost = cfg.publicHost.ifBlank { LanAddress.localIpv4() }
        )
        val http = UrlConnectionHttpText()
        val mediaToken = Any().also { mediaGraphToken = it }
        return AppGraph(
            config = effective,
            tv = controller,
            liveApi = RealBiliLiveApi(http, liveQn = effective.liveQn),
            videoResolver = RealVideoUrlResolver(http),
            fetcher = HttpUrlConnectionFetcher(baseHeaders = emptyMap()),
            sessionProvider = { initial },
            onState = { s ->
                Ctl.onState(s)
                tracePlaybackState(s)
            },
            onMediaEvent = { event -> traceMedia(event, mediaToken) },
            onMessage = { code, text ->
                store.trace("恢复", code, TraceStatus.WARNING, text)
                Ctl.say(text)
            }
        )
    }

    private fun tracePlaybackState(state: PlaybackState) {
        val signature = when (state) {
            is PlaybackState.Idle -> "idle-" + state.reason
            is PlaybackState.Starting -> "starting-" + state.index + "-" + state.attempt
            is PlaybackState.Playing -> "playing-" + state.index + "-" + state.startedAtMs
            is PlaybackState.Switching -> "switching-" + state.fromIndex + "-" + state.toIndex
            is PlaybackState.Error -> "error-" + state.kind + "-" + state.atMs
        }
        if (signature == lastTracedPlayback) return
        lastTracedPlayback = signature
        when (state) {
            is PlaybackState.Idle -> {
                releasePlaybackLocks()
                store.trace(
                    "播放", "状态", TraceStatus.INFO, "播放已停止",
                    when (state.reason) {
                        IdleReason.USER_STOP -> "原因：用户停止"
                        IdleReason.IDLE_TIMEOUT -> "原因：空闲超时"
                        IdleReason.NEVER_STARTED -> "原因：尚未开始"
                    }
                )
            }
            is PlaybackState.Starting -> store.trace(
                "播放", "等待电视", TraceStatus.INFO,
                "已发送唤醒和起播命令，等待回执",
                "项目：" + WebVideo.redact(state.session.target(state.index)) +
                    "\n尝试：" + state.attempt + "/3" +
                    "\n模式：" + state.session.mode
            )
            is PlaybackState.Playing -> {
                acquirePlaybackLocks()
                store.trace(
                "播放", "电视回执", TraceStatus.SUCCESS, "电视已接受起播命令",
                "项目：" + WebVideo.redact(state.session.target(state.index)) +
                    "\n下一次切换：" + state.nextSwitchAtMs + "（毫秒时间戳）" +
                    "\n说明：这表示电视播放器接受了命令；媒体是否持续可播由后续探测确认。",
                playbackElapsed()
            )
            }
            is PlaybackState.Switching -> store.trace(
                "播放", "换台", TraceStatus.INFO,
                "正在从第 " + (state.fromIndex + 1) + " 项切到第 " + (state.toIndex + 1) + " 项",
                "目标：" + WebVideo.redact(state.session.target(state.toIndex)) +
                    "\n原因：" + state.reason
            )
            is PlaybackState.Error -> store.trace(
                "播放", "电视回执", TraceStatus.ERROR, state.kind.userText,
                "错误分类：" + state.kind +
                    "\n重试策略：由错误类型、次数上限与用户停止状态共同决定" +
                    "\n详情：" + state.detail.ifBlank { "电视或播放引擎没有返回更多信息" },
                playbackElapsed()
            )
        }
    }

    private fun playbackElapsed(): Long? =
        if (currentPlaybackStartedAt > 0) System.currentTimeMillis() - currentPlaybackStartedAt else null

    private fun liveApi(): BiliLiveApi =
        RealBiliLiveApi(UrlConnectionHttpText(), liveQn = store.config().liveQn)

    private fun stopPlayback() {
        val stopTicket = playbackRequests.next() // no main-thread wait on a slow ADB launch
        activeLive = null
        store.playback.stopped = true
        Ctl.onUserStopped()
        clearPlaylist("用户停止")
        releasePlaybackLocks()
        Ctl.bg {
            synchronized(playbackCommit) {
                // A subsequent explicit play supersedes this stop job.
                if (!playbackRequests.isCurrent(stopTicket)) return@bg
                runCatching { graph?.stop() }
                store.log("play", "用户停止")
                store.trace("播放", "停止", TraceStatus.INFO, "用户主动停止播放，不自动恢复")
                updateNotification("已停止")
            }
        }
    }

    @Volatile private var latestMediaRequest = -1L
    private var liveRecoveryWindow = 0L
    private var liveRecoveryCount = 0

    @Volatile private var activeLive: LivePlayback? = null

    private fun checkedStream(room: Long): FlvStream {
        val api = liveApi()
        check(api.roomInfo(room).live) { "未开播" }
        return checkLiveStream(api.flvStream(room), HttpUrlConnectionFetcher(emptyMap(), tvrc.core.http.TlsPolicy.NONE))
    }

    private fun recoverLive(live: LivePlayback, reason: String) {
        val request = live.request
        fun current() = activeLive === live && playbackRequests.isCurrent(live.ticket) &&
            live.request == request && live.recoveryAllowed && Ctl.state is PlaybackState.Playing &&
            !Ctl.userStopped && !store.playback.stopped
        val now = System.currentTimeMillis()
        if (now - liveRecoveryWindow > 600_000L) { liveRecoveryWindow = now; liveRecoveryCount = 0 }
        if (liveRecoveryCount >= 3) {
            if (liveRecoveryCount == 3) {
                liveRecoveryCount++
                store.log("live", "房间 ${live.room} 已达 10 分钟内 3 次恢复上限")
            }
            return
        }
        val count = ++liveRecoveryCount
        Ctl.bg {
            if (!current()) return@bg
            store.log("live", "房间 ${live.room} 直播中断 $reason，检查恢复 $count/3，$mediaEnvironment")
            val stream = runCatching { checkedStream(live.room) }.getOrElse {
                store.trace("恢复", "直播断流", TraceStatus.WARNING, "直播源尚未就绪，未重新拉起",
                    "房间 ${live.room}，第 $count/3 次，${it.javaClass.simpleName}")
                return@bg
            }
            synchronized(playbackCommit) {
                if (!current() || Ctl.tvPlaying) return@bg
                val ticket = playbackRequests.nextIfCurrent(live.ticket) ?: return@bg
                val item = LibItem("", ItemKind.LIVE, Ctl.playingTitle, roomId = live.room)
                startItem(item, "recovery", ticket, stream)
            }
        }
    }

    private fun traceMedia(event: MediaTransferEvent, graphToken: Any) {
        if (graphToken !== mediaGraphToken) return
        Ctl.onRelayEvent(event)
        val d = MediaDiagnostics.describe(event)
        val env = mediaEnvironment
        mediaTraceWriter.submit { store.trace("媒体链路", d.action, d.status, d.summary, d.details + "\n" + env, event.elapsedMs) }
        // Late EOF from an old socket is diagnostic evidence only, not a reason to relaunch.
        if (event.headOnly || Ctl.userStopped || Ctl.state is PlaybackState.Idle) return
        val state = Ctl.state
        val target = when (state) {
            is PlaybackState.Playing -> state.session.target(state.index)
            is PlaybackState.Starting -> state.session.target(state.index)
            is PlaybackState.Switching -> state.session.target(state.toIndex)
            else -> ""
        }
        val identity = runCatching {
            val uri = java.net.URI(target)
            val query = tvrc.core.http.HttpParsing.parseQuery(uri.rawQuery.orEmpty())
            if (uri.path == "/video") query["bvid"] else query["room"]?.let { "room:$it" }
        }.getOrNull()
        val partIdentity = if (identity != null && target.contains("cid=")) {
            identity + ":" + tvrc.core.http.HttpParsing.parseQuery(java.net.URI(target).rawQuery.orEmpty())["cid"]
        } else identity
        if (partIdentity != event.mediaIdentity) return
        if (event.kind == tvrc.core.http.MediaKind.LIVE) {
            val live = activeLive ?: return
            if (!playbackRequests.isCurrent(live.ticket)) return
            live.observe(event, System.currentTimeMillis())
            if (live.request != event.requestId) return
            if (event.phase in listOf(MediaPhase.FIRST_BYTE, MediaPhase.FAILURE, MediaPhase.END)) {
                mediaTraceWriter.submit {
                    store.log("live", "房间 ${live.room} ${event.phase} ${event.failure ?: ""}，$env")
                }
            }
        }
        if (event.phase == MediaPhase.REQUEST) {
            latestMediaRequest = event.requestId
            videoFailure = null
        }
        if (event.requestId != latestMediaRequest) return
        if (event.phase == MediaPhase.FIRST_BYTE || event.phase == MediaPhase.PROGRESS) {
            if (event.kind == tvrc.core.http.MediaKind.VIDEO && playlistQueue.isNotEmpty()) {
                playlistSawPlaying = true
                videoFailure = null
            }
        }
        if (event.kind == tvrc.core.http.MediaKind.VIDEO && event.phase == MediaPhase.FAILURE &&
            event.failure !in listOf(MediaFailure.CLIENT_WRITE, MediaFailure.SERVER_CLOSED) && playlistQueue.isNotEmpty()) {
            val generation = playlistGeneration
            if (playbackRequests.isCurrent(generation)) {
                videoFailure = VideoFailure(generation, event.requestId)
                mediaTraceWriter.submit {
                    store.trace("播放", "传输中断", TraceStatus.WARNING, "保留当前视频和断点", "确认电视重新在线且播放器未运行后才尝试续播。\n" + env)
                }
            }
        }
        if (event.phase in listOf(MediaPhase.FAILURE, MediaPhase.RETRY, MediaPhase.FIRST_BYTE, MediaPhase.PROGRESS, MediaPhase.END)) {
            if (event.failure !in listOf(MediaFailure.CLIENT_WRITE, MediaFailure.SERVER_CLOSED)) {
                Ctl.onMediaText(d.summary)
            }
        }
    }

    /** Passive connectivity observation; no speed-test traffic and no automatic player restart. */
    private fun sampleNetwork() {
        val signature = runCatching {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val network = cm.activeNetwork
            val caps = network?.let { cm.getNetworkCapabilities(it) }
            when {
                caps == null -> "无可用默认网络"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "有线网络"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "移动网络（电视可能无法访问手机代理）"
                else -> "其他网络"
            } + "; 网络标识=" + (network?.toString() ?: "无")
        }.getOrElse { "网络状态未知：" + it.javaClass.simpleName }
        if (signature == lastNetworkSignature) return
        lastNetworkSignature = signature
        store.trace("网络", "连接变化", if (signature.startsWith("无")) TraceStatus.WARNING else TraceStatus.INFO,
            signature, "被动采样，不是延迟或丢包检测；切换网络后若电视无法播放，请检查电视能否访问手机代理地址。不会自动重开视频。")
    }

    // ---- 周期任务：探针 + 节目单 + 开播监控 ----

    private fun tick() {
        if (activeLive != null || activeVideo != null || playlistQueue.isNotEmpty()) {
            val power = getSystemService(PowerManager::class.java)
            val env = "App 前台：${Ctl.activityVisible}；手机亮屏：${power?.isInteractive}；手机深度休眠：${power?.isDeviceIdleMode}"
            if (env != mediaEnvironment) {
                mediaEnvironment = env
                val room = activeLive?.room
                mediaTraceWriter.submit {
                    store.trace("后台", "播放环境变化", TraceStatus.INFO, env)
                    if (room != null) store.log("live", "房间 $room，$env")
                }
            }
        }
        maybeAutomaticPlayback()
        if (Ctl.state is PlaybackState.Playing || store.schedules().any { it.enabled } || (store.monitorEnabled && store.monitors().any { it.enabled })) acquirePlaybackLocks()
        val now = System.currentTimeMillis()
        if (now >= monitorNextAt) {
            monitorNextAt = now + 5_000L
            if (!probeRunning) {
                probeRunning = true
                Ctl.bg { try { sampleNetwork(); probeTv() } finally { probeRunning = false } }
            }
        }
        if (now >= scheduleNextAt) {
            scheduleNextAt = now + 20_000L
            Ctl.bg { runDueSchedules() }
        }
        if (store.monitorEnabled && now >= monitorPollAt) {
            monitorPollAt = now + pollIntervalMs()
            Ctl.bg { pollMonitors() }
        }
        updateNotification(Ctl.stateText() + (if (Ctl.playingTitle.isNotBlank()) " · " + Ctl.playingTitle else ""))
        handler?.postDelayed({ tick() }, 1_000L)
    }

    @Volatile
    private var monitorPollAt = 0L

    /** 自动续播未播完队列，或在空闲时回落到默认合集/账号循环（后台执行，避免主线程 I/O）。 */
    private fun maybeAutomaticPlayback() {
        val now = System.currentTimeMillis()
        if (automaticRunning || now < automaticNextAt || store.playback.stopped || Ctl.userStopped) return
        if (Ctl.state is PlaybackState.Error || Ctl.state is PlaybackState.Starting || Ctl.state is PlaybackState.Switching) return
        if (playlistQueue.isNotEmpty() || activeVideo != null || activeLive != null) return
        if (store.config().tvHost.isBlank()) return
        val observed = playbackRequests.snapshot()
        automaticNextAt = now + 60_000L
        automaticRunning = true
        Ctl.bg {
            try {
                if (store.playback.stopped || Ctl.userStopped || playlistQueue.isNotEmpty() ||
                    activeVideo != null || activeLive != null) return@bg
                val saved = if (store.playback.autoResume) store.playback.queue() else emptyList()
                if (saved.isNotEmpty()) {
                    val ticket = playbackRequests.nextIfCurrent(observed) ?: return@bg
                    playlistQueue = saved
                    playlistIndex = 0
                    playlistRepeat = store.playback.repeat()
                    playlistReason = store.playback.reason()
                    playlistGeneration = ticket
                    launchPlaylistItem(ticket)
                } else {
                    if (store.playback.randomFavorites) {
                        val favorites = store.items().filter { it.favorite && !it.isWebPage }
                            .flatMap { if (it.isCollection) it.playableItems() else listOf(it) }
                            .filter { it.kind == ItemKind.VIDEO && !it.isCollection }
                        val selected = favorites.randomOrNull()
                        if (selected != null) {
                            val ticket = playbackRequests.nextIfCurrent(observed) ?: return@bg
                            store.log("fallback", "随机收藏：${selected.title}")
                            startPlaylist(listOf(selected.id), "fallback", ticket)
                        }
                    } else {
                        val id = store.playback.fallbackId
                        if (id.isNotBlank() && store.item(id)?.isWebPage == false) {
                            val ticket = playbackRequests.nextIfCurrent(observed) ?: return@bg
                            startPlaylist(listOf(id), "fallback", ticket, true)
                        }
                    }
                }
            } finally {
                automaticRunning = false
            }
        }
    }

    private fun pollIntervalMs(): Long {
        val base = store.pollSeconds * 1_000L
        val boosted = if (store.monitors().any { it.lastLive }) base * 3 else base
        return (boosted + backoffMs).coerceIn(20_000L, 600_000L)
    }

    private fun probeTv(): Boolean {
        val observedGeneration = playbackRequests.snapshot()
        val controller = tv ?: return false
        val status = runCatching { controller.probe() }.getOrNull() ?: return false
        val ping = transport?.shell("echo TVRC_ADB_OK", 5_000)
        val connected = ping?.ok == true && ping.stdout.trim() == "TVRC_ADB_OK"
        tvProbeSamples++
        if (connected) tvProbeFailures = 0 else tvProbeFailures++
        if (tvProbeSamples % 6 == 0 || !connected) {
            store.trace("电视", "连接采样", if (connected) TraceStatus.INFO else TraceStatus.WARNING,
                if (connected) "ADB 可达，媒体画面仍需电视确认" else "本次 ADB 探测失败（不代表视频已中断）",
                "连续失败：$tvProbeFailures；进程存活：${status.alive}；系统播放状态：${status.playing}；原始状态：${status.state}；进度：${status.positionMs ?: "无"}/${status.durationMs ?: "无"}\n" +
                    "CPU锁：${wakeLock?.isHeld}；WiFi锁：${wifiLock?.isHeld}；屏幕：${getSystemService(PowerManager::class.java)?.isInteractive}；电池豁免：${getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(packageName)}\n" +
                    "单次超时不重启播放器；持续失败请检查电视电源、网络连接、IP、调试授权。")
        }
        Ctl.onProbe(status)
        Ctl.onStatusChanged(Ctl.proxyPort, connected, status.playing)
        if (connected != lastTvConnected || status.playing != lastTvPlaying) {
            store.trace(
                "电视", "状态变化",
                if (connected) TraceStatus.SUCCESS else TraceStatus.ERROR,
                "ADB " + (if (connected) "在线" else "离线") +
                    "，播放状态" + (if (status.playing) "已确认" else "未确认"),
                "进程存活：" + status.alive +
                    (if (ping?.ok != true) "\nADB 详情：" + (ping?.stderr ?: "未返回") else "")
            )
            lastTvConnected = connected
            lastTvPlaying = status.playing
        }
        synchronized(playbackCommit) {
            if (playbackRequests.isCurrent(observedGeneration)) {
                if (connected && (status.playing || status.state == 2)) {
                    activeVideo?.let { item -> status.positionMs?.let {
                        if (it > 0L) playlistObservedPosition = true
                        lastPositionMs = it
                        lastDurationMs = status.durationMs?.takeIf { d -> d > 0 } ?: item.durationMs
                        store.playback.savePosition(item, it)
                    } }
                }
                maybeAdvancePlaylist(status, connected)
                val live = activeLive
                if (live != null && live.ticket == observedGeneration && Ctl.state is PlaybackState.Playing &&
                    !Ctl.userStopped && !store.playback.stopped) {
                    live.recoveryReason(System.currentTimeMillis(), connected, status)?.let {
                        recoverLive(live, it)
                    }
                }
            }
        }
        return connected
    }

    private fun reasonLabel(reason: String): String = when (reason) {
        "schedule" -> "节目单"
        "monitor" -> "开播抢播"
        "recovery" -> "直播恢复"
        "fallback" -> "默认连续播放"
        else -> "手动"
    }

    private fun diagnosticItem(item: LibItem): String = when (item.kind) {
        ItemKind.LIVE -> "类型：直播\n房间：" + (item.roomId ?: 0) + "\n标题：" + item.title
        ItemKind.VIDEO -> "类型：视频\nBV：" + (item.bvid ?: "无") + "\n标题：" + item.title
        ItemKind.SERIES -> "类型：合集\n标题：" + item.title + "\n集数：" + item.bvids.size
    }

    private fun runDueSchedules() {
        val cal = java.util.Calendar.getInstance()
        val dayIndex = when (cal.get(java.util.Calendar.DAY_OF_WEEK)) {
            java.util.Calendar.MONDAY -> 1
            java.util.Calendar.TUESDAY -> 2
            java.util.Calendar.WEDNESDAY -> 3
            java.util.Calendar.THURSDAY -> 4
            java.util.Calendar.FRIDAY -> 5
            java.util.Calendar.SATURDAY -> 6
            else -> 7
        }
        val dateKey = SimpleDateFormat("yyyy-MM-dd", Locale.CHINA).format(Date())
        val hh = cal.get(java.util.Calendar.HOUR_OF_DAY)
        val mm = cal.get(java.util.Calendar.MINUTE)
        for (s in store.schedules()) {
            if (!s.enabled) continue
            if (s.days.isNotEmpty() && dayIndex !in s.days) continue
            val due = s.hour == hh && s.minute == mm
            val runKey = dateKey + " " + s.timeText()
            if (!due || s.lastRunKey == runKey) continue
            val ids = s.allItemIds.filter { store.item(it)?.isWebPage == false }
            if (ids.isEmpty()) continue
            store.markScheduleRun(s.id, runKey)
            store.log("schedule", "到点执行：" + s.title + "（" + s.timeText() + "）")
            if (s.wake) {
                val wake = runCatching { tv?.wake() }
                if (wake.isFailure || wake.getOrNull()?.ok == false) {
                    store.trace(
                        "节目单", "唤醒电视", TraceStatus.WARNING, "唤醒电视没有成功，继续尝试播放",
                        "节目：" + s.title +
                            "\n详情：" + (wake.exceptionOrNull()?.message ?: wake.getOrNull()?.detail ?: "播放器未连接")
                    )
                }
                Thread.sleep(1_200L)
                runCatching { tv?.wake() }
            }
            store.playback.stopped = false
            Ctl.onExplicitPlay()
            if (ids.size > 1) startPlaylist(ids, "schedule")
            else ids.firstOrNull()?.let { playItem(it, "schedule") }
        }
    }

    private fun pollMonitors() {
        val observedGeneration = playbackRequests.snapshot()
        if (!store.monitorEnabled) return
        val list = store.monitors().filter { it.enabled }
        if (list.isEmpty()) {
            backoffMs = 0L
            return
        }
        var failures = 0
        for (m in list) {
            val result = runCatching { liveApi().roomInfo(m.roomId) }
            val info = result.getOrNull()
            if (info == null) {
                failures++
                store.trace(
                    "直播监控", "开播检查", TraceStatus.WARNING, "无法查询直播间状态",
                    "房间：" + m.roomId + "\n标题：" + m.title +
                        "\n异常：" + (result.exceptionOrNull()?.message ?: "接口返回空")
                )
                continue
            }
            if (!store.monitorEnabled || store.monitors().none { it == m }) continue
            val changed = info.live != m.lastLive
            val updated = m.copy(
                title = info.title.ifBlank { m.title },
                lastLive = info.live,
                lastChangeAt = if (changed) System.currentTimeMillis() else m.lastChangeAt
            )
            store.updateMonitor(updated)
            if (!changed) continue
            if (info.live) {
                store.log("monitor", "开播：" + updated.title + "（房间 " + m.roomId + "）")
                notifyLive(updated)
                maybeGrab(updated, observedGeneration)
                // Keep the original generation: lower priority rooms cannot supersede this grab.
            } else {
                store.log("monitor", "下播：" + updated.title)
                cancelLiveNotification(m.roomId)
            }
        }
        backoffMs = if (failures > 0) (backoffMs + 30_000L).coerceAtMost(300_000L) else 0L
        Ctl.refresh()
    }

    /** 抢播规则（R-08）：priority>0 才打断；用户手动停止时必须显式允许覆盖。 */
    private fun maybeGrab(m: MonitorItem, observedGeneration: Long) {
        if (m.priority <= 0) return
        if (Ctl.userStopped && !m.allowOverride) {
            store.log("monitor", "跳过抢播：" + m.title + "（用户手动停止且未允许覆盖）")
            return
        }
        val currentTarget = (Ctl.state as? PlaybackState.Playing)?.let { it.session.target(it.index) }
        val currentRoom = runCatching {
            tvrc.core.http.HttpParsing.parseQuery(java.net.URI(currentTarget.orEmpty()).rawQuery.orEmpty())["room"]?.toLongOrNull()
        }.getOrNull()
        if (currentRoom == m.roomId) {
            store.trace("直播监控", "抢播", TraceStatus.INFO, "目标直播已在播放，保持当前播放", "房间：" + m.roomId)
            return
        }
        Ctl.bg { prepareGrab(m.roomId, observedGeneration, automatic = true) }
    }

    private fun prepareGrab(room: Long, observed: Long, automatic: Boolean, attempt: Int = 1) {
        fun permitted(): Boolean {
            if (!playbackRequests.isCurrent(observed) || Ctl.service !== this) return false
            if (!automatic) return true
            val m = store.monitors().firstOrNull { it.roomId == room } ?: return false
            return store.monitorEnabled && m.enabled && m.lastLive && m.priority > 0 &&
                (m.allowOverride || !(Ctl.userStopped || store.playback.stopped))
        }
        if (!permitted()) return
        val stream = runCatching { checkedStream(room) }.getOrElse { error ->
            if (!permitted()) return
            val why = if (error is IllegalStateException) error.message else error.javaClass.simpleName
            val msg = "房间 $room 直播预检失败 $attempt/3，保持原播放（$why）"
            store.log("monitor", msg)
            store.trace("直播监控", "抢播预检", TraceStatus.WARNING, msg, mediaEnvironment)
            if (attempt < 3) handler?.postDelayed({
                Ctl.bg { prepareGrab(room, observed, automatic, attempt + 1) }
            }, 10_000L * attempt)
            else Ctl.say(msg)
            return
        }
        synchronized(playbackCommit) {
            if (!permitted()) return
            val ticket = playbackRequests.nextIfCurrent(observed) ?: return
            val title = store.monitors().firstOrNull { it.roomId == room }?.title.orEmpty()
            val item = store.items().firstOrNull { it.kind == ItemKind.LIVE && it.roomId == room }
                ?: LibItem("", ItemKind.LIVE, title.ifBlank { "直播间 $room" }, roomId = room)
            store.log("monitor", "房间 $room 已验证直播流，开始切换")
            startItem(item, "monitor", ticket, stream)
        }
    }

    // ---- 通知 ----

    private fun createChannels() {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannel(
            NotificationChannel(CH_PLAY, "播放服务", NotificationManager.IMPORTANCE_LOW).apply {
                description = "代理与播放状态常驻通知"
            }
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_LIVE, "开播提醒", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "关注的直播间开播时提醒"
            }
        )
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stop = PendingIntent.getService(
            this, 1,
            Intent(this, PlaybackService::class.java).apply { action = ACTION_STOP },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return Notification.Builder(this, CH_PLAY)
            .setContentTitle("B站直播遥控器")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "停止", stop).build())
            .setOngoing(true)
            .build()
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        } else {
            startForeground(NOTIF_ID, notification)
        }
    }

    private fun updateNotification(text: String) {
        runCatching {
            val nm = getSystemService(NotificationManager::class.java)
            nm?.notify(NOTIF_ID, buildNotification(text))
        }
    }

    private fun notifyLive(m: MonitorItem) {
        val nm = getSystemService(NotificationManager::class.java)
        val open = PendingIntent.getActivity(
            this, 100,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notif = Notification.Builder(this, CH_LIVE)
            .setContentTitle("开播提醒 · " + m.title)
            .setContentText("房间 " + m.roomId + " 刚开播" + (if (m.priority > 0) "，按规则抢播" else ""))
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        runCatching { nm?.notify(LIVE_NOTIF_BASE + (m.roomId % 1000).toInt(), notif) }
    }

    private fun cancelLiveNotification(roomId: Long) {
        runCatching {
            getSystemService(NotificationManager::class.java)?.cancel(LIVE_NOTIF_BASE + (roomId % 1000).toInt())
        }
    }
}
