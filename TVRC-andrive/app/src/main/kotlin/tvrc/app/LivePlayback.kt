package tvrc.app

import tvrc.core.TvStatus
import tvrc.core.bili.FlvStream
import tvrc.core.http.MediaFailure
import tvrc.core.http.MediaPhase
import tvrc.core.http.MediaTransferEvent
import tvrc.core.http.UpstreamFetcher
import tvrc.core.http.UpstreamHeaders

/** A live flag alone does not mean the CDN has a stream yet. */
internal fun checkLiveStream(stream: FlvStream, fetcher: UpstreamFetcher): FlvStream {
    val response = fetcher.open(stream.url, UpstreamHeaders.LIVE, 8_000)
    response.body.use {
        check(response.status in 200..299) { "HTTP ${response.status}" }
        check(it.read() == 'F'.code && it.read() == 'L'.code && it.read() == 'V'.code) { "未收到 FLV 直播头" }
    }
    return stream
}

/** One launch, including mpv's own reconnects. Older sockets cannot restart a previous room. */
internal class LivePlayback(val room: Long, val ticket: Long, private val started: Long) {
    @Volatile var request = -1L
        private set
    private var terminal: String? = null
    private var stoppedSamples = 0
    private var nextCheck = started
    private var lastTransfer = started
    @Volatile var recoveryAllowed = false
        private set

    @Synchronized fun observe(event: MediaTransferEvent, now: Long) {
        if (event.headOnly || event.mediaIdentity != "room:$room") return
        if (event.phase == MediaPhase.REQUEST && event.requestId > request) {
            request = event.requestId
        }
        if (event.requestId != request || event.failure == MediaFailure.SERVER_CLOSED) return
        if (event.phase == MediaPhase.REQUEST || event.phase == MediaPhase.FIRST_BYTE ||
            event.phase == MediaPhase.PROGRESS) {
            lastTransfer = now
            terminal = null
            stoppedSamples = 0
            recoveryAllowed = false
        }
        if (event.phase == MediaPhase.END || event.phase == MediaPhase.FAILURE) {
            terminal = event.failure?.name ?: "EOF"
        }
    }

    @Synchronized fun recoveryReason(now: Long, connected: Boolean, status: TvStatus): String? {
        val missingRequest = request < 0 && now - started >= 30_000
        // 代理每 15 秒上报进度。仅在播放器明确停止时，才用连续三个周期无数据作为恢复依据。
        val stalled = request >= 0 && now - lastTransfer >= 45_000 &&
            (!status.alive || status.state == 1 || status.state == 0)
        val stopped = !status.alive || status.state == 1 || status.state == 0 || status.state == null
        if (!connected || status.playing || !stopped || (!missingRequest && !stalled && terminal == null)) {
            stoppedSamples = 0
            recoveryAllowed = false
            return null
        }
        if (++stoppedSamples < 2 || now < nextCheck) return null
        stoppedSamples = 0
        nextCheck = now + 30_000
        recoveryAllowed = true
        return terminal ?: if (stalled) "直播传输停滞且播放器已停止" else "电视未请求直播流"
    }
}
