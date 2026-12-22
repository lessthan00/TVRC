package tvrc.app

import org.junit.Assert.*
import org.junit.Test
import tvrc.core.TvStatus
import tvrc.core.bili.FlvStream
import tvrc.core.http.*

class LivePlaybackTest {
    private val room = LivePlayback(22, 1, 0)
    private val stopped = TvStatus(true, false, 1)
    private val request = MediaTransferEvent(7, "room:22", MediaKind.LIVE, MediaPhase.REQUEST)

    @Test fun preflightRejectsUnavailableOrNonFlvStreams() {
        val stream = FlvStream(22, "https://example.test/live", "example.test")
        fun check(code: Int, content: String) = checkLiveStream(stream, object : UpstreamFetcher {
            override fun open(url: String, requestHeaders: Map<String,String>, timeoutMs: Int) =
                UpstreamResponse(code, emptyMap(), content.byteInputStream(), -1)
        })
        assertThrows(IllegalStateException::class.java) { check(403, "FLV") }
        assertThrows(IllegalStateException::class.java) { check(200, "<html>") }
        assertThrows(IllegalStateException::class.java) { check(200, "") }
        assertEquals(stream, check(200, "FLV"))
    }

    @Test fun oldRoomAndSupersededSocketCannotRestartNewRoom() {
        room.observe(request, 0)
        room.observe(request.copy(requestId = 8), 0)
        room.observe(request.copy(phase = MediaPhase.END), 0)
        room.observe(request.copy(requestId = 9, mediaIdentity = "room:11", phase = MediaPhase.END), 0)
        repeat(3) { assertNull(room.recoveryReason(35_000, true, stopped)) }
    }

    @Test fun onlyConfirmedLossAfterDisconnectTriggersRecovery() {
        room.observe(request, 0)
        room.observe(request.copy(phase = MediaPhase.FAILURE, failure = MediaFailure.CLIENT_WRITE), 0)
        repeat(3) {
            assertNull(room.recoveryReason(40_000, false, stopped))
            assertNull(room.recoveryReason(40_000, true, TvStatus(true, false, 2)))
            assertNull(room.recoveryReason(40_000, true, TvStatus(true, false, 6)))
            assertNull(room.recoveryReason(40_000, true, TvStatus(true, true, 3)))
        }
        assertNull(room.recoveryReason(45_000, true, stopped))
        assertEquals("CLIENT_WRITE", room.recoveryReason(50_000, true, stopped))
        assertTrue(room.recoveryAllowed)
        assertNull(room.recoveryReason(52_000, true, TvStatus(true, false, 2)))
        assertFalse(room.recoveryAllowed)
        repeat(3) { assertNull(room.recoveryReason(55_000, true, stopped)) }
    }

    @Test fun noRequestAfterLaunchNeedsGraceAndTwoProbes() {
        repeat(2) { assertNull(room.recoveryReason(25_000, true, stopped)) }
        assertNull(room.recoveryReason(30_000, true, stopped))
        assertNotNull(room.recoveryReason(35_000, true, stopped))
    }

    @Test fun silentSocketOnlyRecoversAfterConfirmedStopAndFreshBytesCancelIt() {
        room.observe(request, 0)
        room.observe(request.copy(phase = MediaPhase.FIRST_BYTE), 5_000)
        repeat(3) { assertNull(room.recoveryReason(49_000, true, stopped)) }
        repeat(3) {
            assertNull(room.recoveryReason(51_000, true, TvStatus(true, false, null)))
            assertNull(room.recoveryReason(51_000, true, TvStatus(true, false, 6)))
            assertNull(room.recoveryReason(51_000, true, TvStatus(true, false, 2)))
        }
        assertNull(room.recoveryReason(55_000, true, stopped))
        assertNotNull(room.recoveryReason(60_000, true, stopped))
        room.observe(request.copy(phase = MediaPhase.PROGRESS), 61_000)
        assertFalse(room.recoveryAllowed)
        repeat(3) { assertNull(room.recoveryReason(92_000, true, stopped)) }
    }
}
