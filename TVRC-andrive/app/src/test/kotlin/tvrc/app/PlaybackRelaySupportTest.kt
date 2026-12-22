package tvrc.app

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import tvrc.core.TvStatus

class PlaybackRelaySupportTest {
    private val gone = TvStatus(alive = false, playing = false)

    @Test fun onlyReachableMissingPlayerWithAKnownPositionCanBeRecovered() {
        assertTrue(VideoRelayRecovery.mayCountStoppedSample(true, gone, true, false, true, 20_000L))
        assertFalse(VideoRelayRecovery.mayCountStoppedSample(false, gone, true, false, true, 20_000L))
        assertFalse(VideoRelayRecovery.mayCountStoppedSample(true, gone, true, false, true, null))
        assertFalse(VideoRelayRecovery.mayCountStoppedSample(true, gone, true, false, true, 0L))
    }

    @Test fun staleRequestExplicitStopAndDisabledResumeNeverRestartPlayback() {
        assertFalse(VideoRelayRecovery.mayCountStoppedSample(true, gone, false, false, true, 20_000L))
        assertFalse(VideoRelayRecovery.mayCountStoppedSample(true, gone, true, true, true, 20_000L))
        assertFalse(VideoRelayRecovery.mayCountStoppedSample(true, gone, true, false, false, 20_000L))
    }

    @Test fun playingPausedBufferingAndUnknownNeverQualifyAsExited() {
        val notExited = listOf(
            TvStatus(true, true, 3), TvStatus(true, false, 2), TvStatus(true, false, 6),
            TvStatus(true, false, null), TvStatus(true, false, 1), TvStatus(false, false, 2)
        )
        for (status in notExited) {
            assertFalse("should not restart $status",
                VideoRelayRecovery.mayCountStoppedSample(true, status, true, false, true, 20_000L))
        }
    }

    @Test fun blockedDiagnosticDiskWorkDoesNotBlockRelayOrGrowTheQueue() {
        val gate = CountDownLatch(1)
        val writing = CountDownLatch(1)
        val lastWritten = CountDownLatch(1)
        val progressWritten = AtomicInteger(0)
        val submitter = Executors.newSingleThreadExecutor()
        try {
            PlaybackTraceWriter(3).use { writer ->
                writer.submit {
                    writing.countDown()
                    gate.await(5, TimeUnit.SECONDS)
                }
                assertTrue(writing.await(2, TimeUnit.SECONDS))
                submitter.submit {
                    repeat(40) { writer.submit { progressWritten.incrementAndGet() } }
                    writer.submit { lastWritten.countDown() }
                }.get(2, TimeUnit.SECONDS) // completes while the diagnostic writer is still blocked
                assertEquals(0, progressWritten.get())
                gate.countDown()
                assertTrue(lastWritten.await(2, TimeUnit.SECONDS))
                assertEquals(2, progressWritten.get()) // two most recent progress records, then last record
            }
        } finally {
            gate.countDown()
            submitter.shutdownNow()
        }
    }
}
