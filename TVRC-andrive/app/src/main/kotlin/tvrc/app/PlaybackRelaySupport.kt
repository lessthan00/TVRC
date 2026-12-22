package tvrc.app

import java.io.Closeable
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import tvrc.core.TvStatus

/** Media sockets must never wait for a full diagnostic-file rewrite. Old events can be dropped. */
internal class PlaybackTraceWriter(capacity: Int = 48) : Closeable {
    private val executor = ThreadPoolExecutor(
        1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(capacity),
        { task -> Thread(task, "tvrc-media-diagnostics").apply { isDaemon = true } },
        ThreadPoolExecutor.DiscardOldestPolicy()
    )

    fun submit(trace: () -> Unit) = executor.execute { runCatching(trace) }

    override fun close() { executor.shutdownNow() }
}

/** Pure policy: no restart for silence, buffering, stale evidence, or unknown playback state. */
internal object VideoRelayRecovery {
    const val CONFIRMATIONS = 2
    const val MAX_RETRIES = 3

    fun mayCountStoppedSample(
        connected: Boolean, status: TvStatus, currentRequest: Boolean, userStopped: Boolean,
        resumeEnabled: Boolean, observedPositionMs: Long?
    ): Boolean = connected && currentRequest && !userStopped && resumeEnabled &&
        (observedPositionMs ?: 0L) > 0L && !status.playing && !status.alive && status.state == null
}
