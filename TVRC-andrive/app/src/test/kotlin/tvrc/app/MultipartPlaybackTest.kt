package tvrc.app

import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import tvrc.core.TvStatus
import tvrc.core.bili.HttpText

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class MultipartPlaybackTest {
    // A queue installed by reflection also needs the active playback ticket.
    private fun activateQueue(service: PlaybackService) {
        val gate = PlaybackService::class.java.getDeclaredField("playbackRequests")
            .apply { isAccessible = true }.get(service) as PlaybackRequestGate
        PlaybackService::class.java.getDeclaredField("playlistGeneration")
            .apply { isAccessible = true }.setLong(service, gate.next())
        Ctl.onExplicitPlay()
    }

    @Test
    fun pageNamesAndCidSurvivePersistenceAndScheduleLookup() {
        val http = object : HttpText {
            override fun get(url: String, headers: Map<String, String>, timeoutMs: Int) =
                """{"data":{"title":"Carlin","videos":2,"pages":[{"cid":11,"page":1,"part":"First"},{"cid":22,"page":2,"part":"Second"}]}}"""
        }
        val info = ViewInfoApi(http).info("BV1dW411e7Wd")!!
        assertEquals(listOf(11L, 22L), info.parts.map { it.cid })
        assertEquals("P2 Second", info.parts[1].title)
        val store = Store(RuntimeEnvironment.getApplication())
        val old = store.upsert(LibItem("", ItemKind.VIDEO, "Old", bvid = "BV1dW411e7Wd"))
        val group = store.upsert(LibItem("", ItemKind.SERIES, info.title, bvid = "BV1dW411e7Wd", episodes = info.parts))
        assertEquals(old.id, group.id)
        assertEquals(ItemKind.SERIES, group.kind)
        val restored = Store(RuntimeEnvironment.getApplication()).item(group.playableItems()[1].id)!!
        assertEquals(22L, restored.cid)
        assertTrue(restored.title.contains("P2 Second"))
        store.removeItem(group.id)
    }

    @Test
    fun viewResponseExposesUgcCollectionIdentity() {
        val http = object : HttpText {
            override fun get(url: String, headers: Map<String, String>, timeoutMs: Int) =
                """{"data":{"title":"First","videos":1,"pages":[{"cid":11,"page":1,"part":"First"}],"ugc_season":{"id":456,"mid":123,"title":"Collection"}}}"""
        }
        val info = ViewInfoApi(http).info("BV1dW411e7Wd")!!
        assertEquals(123L, info.ugcMid)
        assertEquals(456L, info.ugcSeasonId)
        assertEquals("Collection", info.ugcSeasonTitle)
    }

    @Test
    fun importingUgcCollectionLoadsEveryArchiveEntry() {
        val http = object : HttpText {
            override fun get(url: String, headers: Map<String, String>, timeoutMs: Int) =
                """{"data":{"title":"First","videos":1,"pages":[{"cid":11,"page":1,"part":"First"}],"ugc_season":{"id":456,"mid":123,"title":"Collection"}}}"""
        }
        val archives = listOf(
            tvrc.core.bili.ArchiveItem("BV1dW411e7Wd", "First", "", 189, 0),
            tvrc.core.bili.ArchiveItem("BV1dW411e7We", "Second", "", 240, 0)
        )
        val archiveApi = object : tvrc.core.bili.BiliArchiveApi {
            override fun seriesPage(mid: Long, seriesId: Long, pageNum: Int, pageSize: Int) = tvrc.core.bili.ArchivePage(emptyList(), 0)
            override fun seasonPage(mid: Long, seasonId: Long, pageNum: Int, pageSize: Int) = tvrc.core.bili.ArchivePage(archives, archives.size)
            override fun seriesAll(mid: Long, seriesId: Long, pageSize: Int, maxPages: Int) = emptyList<tvrc.core.bili.ArchiveItem>()
            override fun seasonAll(mid: Long, seasonId: Long, pageSize: Int, maxPages: Int) = archives
        }
        val importer = LinkImporter(
            tvrc.core.bili.SourceExpander({ url, _ -> url }),
            object : tvrc.core.bili.BiliLiveApi {
                override fun roomInfo(roomId: Long) = error("not a live source")
                override fun flvStream(roomId: Long) = error("not a live source")
            },
            archiveApi,
            ViewInfoApi(http)
        )
        val outcome = importer.import("https://www.bilibili.com/video/BV1dW411e7Wd") as ImportOutcome.Ok
        assertEquals(ItemKind.SERIES, outcome.items.single().kind)
        assertEquals(listOf("BV1dW411e7Wd", "BV1dW411e7We"), outcome.items.single().episodes.map { it.bvid })
        assertTrue(outcome.note.contains("已展开 2 集"))
    }

    @Test
    fun accountImportFallsBackWhenWbiKeysAreUnavailable() {
        val http = object : HttpText {
            override fun get(url: String, headers: Map<String, String>, timeoutMs: Int): String = when {
                url.contains("/x/web-interface/nav") -> """{"code":-101,"data":{}}"""
                url.contains("/x/space/arc/search") ->
                    """{"code":0,"data":{"list":{"vlist":[{"bvid":"BV1dW411e7Wd","title":"Public video"}]},"page":{"count":1}}}"""
                else -> error("unexpected request $url")
            }
        }
        assertEquals("Public video", ViewInfoApi(http).account(123).single().title)
    }

    @Test
    fun scheduleEditPersistsTimeDaysWakeAndOrder() {
        val store = Store(RuntimeEnvironment.getApplication())
        val first = store.upsert(LibItem("", ItemKind.VIDEO, "First", bvid = "BV1dW411e7Wd"))
        val second = store.upsert(LibItem("", ItemKind.VIDEO, "Second", bvid = "BV1dW411e7We"))
        store.addSchedule(ScheduleItem("", first.id, "Schedule", 20, 0, emptySet(), lastRunKey = "2026-12-11 20:00", itemIds = listOf(first.id, second.id)))
        val original = store.schedules().single()
        store.updateSchedule(original.copy(hour = 8, minute = 30, days = setOf(1, 3), wake = false, itemId = second.id, itemIds = listOf(second.id, first.id)))
        val saved = Store(RuntimeEnvironment.getApplication()).schedules().single()
        assertEquals(original.id, saved.id)
        assertEquals(listOf(second.id, first.id), saved.allItemIds)
        assertEquals(setOf(1, 3), saved.days)
        assertEquals("08:30", saved.timeText())
        assertFalse(saved.wake)
        assertEquals("", saved.lastRunKey)
        store.removeItem(first.id)
        store.removeItem(second.id)
        store.removeSchedule(saved.id)
    }

    @Test
    fun unknownPlayingStateDoesNotSkipAnActivePlayerAfterStartupTimeout() {
        checkQueueRemains(TvStatus(alive = true, playing = false, state = null), false)
    }

    @Test
    fun unknownStateAndBufferingDoNotCountAsFinishedAfterPlayback() {
        checkQueueRemains(TvStatus(alive = true, playing = false, state = null), true)
        checkQueueRemains(TvStatus(alive = true, playing = false, state = 6), true)
    }

    @Test
    fun mediaSessionDisappearingAfterPlayingAdvancesToNextItem() {
        val store = Store(RuntimeEnvironment.getApplication())
        Ctl.store = store
        val controller = Robolectric.buildService(PlaybackService::class.java).create()
        val service = controller.get()
        fun field(name: String) = PlaybackService::class.java.getDeclaredField(name).apply { isAccessible = true }
        val q = listOf(
            LibItem("v1", ItemKind.VIDEO, "Ep1", bvid = "BV1LGkrzeEXX", durationMs = 180_000L),
            LibItem("v2", ItemKind.VIDEO, "Ep2", bvid = "BV1Jk1xzzE7U", durationMs = 180_000L)
        )
        field("playlistQueue").set(service, q)
        activateQueue(service)
        field("playlistIndex").set(service, 0)
        field("lastDurationMs").set(service, 180_000L)
        field("lastPositionMs").set(service, 0L)
        val probe = PlaybackService::class.java.getDeclaredMethod("maybeAdvancePlaylist", TvStatus::class.java, Boolean::class.javaPrimitiveType).apply { isAccessible = true }

        // 确认曾通过 MediaSession 在播（state=3）
        probe.invoke(service, TvStatus(alive = true, playing = true, state = 3), true)
        // 暂停不应切集
        repeat(3) { probe.invoke(service, TvStatus(alive = true, playing = false, state = 2), true) }
        assertEquals(0, field("playlistIndex").get(service))

        // mpv 播完释放 MediaSession（alive=true, state=null）：1 次不切，第 2 次切到下一集且不误判提前中断
        probe.invoke(service, TvStatus(alive = true, playing = false, state = null), true)
        assertEquals(0, field("playlistIndex").get(service))
        probe.invoke(service, TvStatus(alive = true, playing = false, state = null), true)
        assertEquals(1, field("playlistIndex").get(service))
        assertEquals(0, field("incompleteRetries").get(service))

        controller.destroy()
        Ctl.service = null
    }

    @Test
    fun observedPrematurePositionTriggersResumeInsteadOfSkipping() {
        val store = Store(RuntimeEnvironment.getApplication())
        Ctl.store = store
        val controller = Robolectric.buildService(PlaybackService::class.java).create()
        val service = controller.get()
        fun field(name: String) = PlaybackService::class.java.getDeclaredField(name).apply { isAccessible = true }
        val q = listOf(
            LibItem("v1", ItemKind.VIDEO, "Ep1", bvid = "BV1LGkrzeEXX", durationMs = 600_000L),
            LibItem("v2", ItemKind.VIDEO, "Ep2", bvid = "BV1Jk1xzzE7U", durationMs = 600_000L)
        )
        field("playlistQueue").set(service, q)
        activateQueue(service)
        field("playlistIndex").set(service, 0)
        field("lastDurationMs").set(service, 600_000L)
        field("lastPositionMs").set(service, 120_000L)
        field("playlistObservedPosition").set(service, true)
        val probe = PlaybackService::class.java.getDeclaredMethod("maybeAdvancePlaylist", TvStatus::class.java, Boolean::class.javaPrimitiveType).apply { isAccessible = true }

        probe.invoke(service, TvStatus(alive = true, playing = true, state = 3), true)
        probe.invoke(service, TvStatus(alive = true, playing = false, state = null), true)
        probe.invoke(service, TvStatus(alive = true, playing = false, state = null), true)

        assertEquals(0, field("playlistIndex").get(service))
        assertEquals(1, field("incompleteRetries").get(service))

        // 关闭自动续播后，不再从头重播，而是推进到下一集
        store.playback.autoResume = false
        probe.invoke(service, TvStatus(alive = true, playing = true, state = 3), true)
        probe.invoke(service, TvStatus(alive = true, playing = false, state = null), true)
        probe.invoke(service, TvStatus(alive = true, playing = false, state = null), true)
        assertEquals(1, field("playlistIndex").get(service))
        store.playback.autoResume = true

        controller.destroy()
        Ctl.service = null
    }

    @Test
    fun cancelledPlaylistPreparationCannotLaunchAfterAStop() {
        val store = Store(RuntimeEnvironment.getApplication())
        Ctl.store = store
        val item = store.upsert(LibItem("cancel-test", ItemKind.VIDEO, "Test", bvid = "BV1dW411e7Wd"))
        val controller = Robolectric.buildService(PlaybackService::class.java).create()
        val service = controller.get()
        val gate = PlaybackService::class.java.getDeclaredField("playbackRequests").apply { isAccessible = true }.get(service) as PlaybackRequestGate
        val ticket = gate.next()
        gate.next() // A stop supersedes the deferred playlist preparation.
        val start = PlaybackService::class.java.getDeclaredMethod("startPlaylist", List::class.java, String::class.java, Long::class.javaPrimitiveType, Boolean::class.javaPrimitiveType).apply { isAccessible = true }
        start.invoke(service, listOf(item.id), "manual", ticket, false)
        val queue = PlaybackService::class.java.getDeclaredField("playlistQueue").apply { isAccessible = true }.get(service) as List<*>
        assertTrue(queue.isEmpty())
        controller.destroy()
        store.removeItem(item.id)
        Ctl.service = null
    }

    private fun checkQueueRemains(status: TvStatus, sawPlaying: Boolean) {
        Ctl.store = Store(RuntimeEnvironment.getApplication())
        val controller = Robolectric.buildService(PlaybackService::class.java).create()
        val service = controller.get()
        fun set(name: String, value: Any) {
            PlaybackService::class.java.getDeclaredField(name).apply { isAccessible = true }.set(service, value)
        }
        set("playlistQueue", listOf(LibItem("test", ItemKind.VIDEO, "Test", bvid = "BV1dW411e7Wd")))
        activateQueue(service)
        set("playlistLaunchAt", System.currentTimeMillis() - 600_000L)
        set("playlistSawPlaying", sawPlaying)
        val probe = PlaybackService::class.java.getDeclaredMethod("maybeAdvancePlaylist", TvStatus::class.java, Boolean::class.javaPrimitiveType).apply { isAccessible = true }
        repeat(10) { probe.invoke(service, status, true) }
        val queue = PlaybackService::class.java.getDeclaredField("playlistQueue").apply { isAccessible = true }.get(service) as List<*>
        assertEquals(1, queue.size)
        controller.destroy()
        Ctl.service = null
    }
}
