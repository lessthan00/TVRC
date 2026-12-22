package tvrc.app

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w393dp-h873dp-xhdpi")
class DiagnosticsTest {

    @Before
    fun setUp() {
        val context = RuntimeEnvironment.getApplication()
        val store = Store(context)
        store.clearDiagnostics()
        Ctl.store = store
        Ctl.service = null
    }

    @After
    fun tearDown() {
        Ctl.store?.clearDiagnostics()
        Ctl.store = null
        Ctl.service = null
    }

    @Test
    fun tracesPersistWithStatusTargetAndElapsedTime() {
        val store = Ctl.store!!
        store.trace(
            "导入", "完成", TraceStatus.SUCCESS, "已导入 1 条（1 条直播）",
            "目标：直播 #26312812 · 6点比赛", 1_234
        )
        store.trace(
            "播放", "电视回执", TraceStatus.ERROR, "电视端播放失败",
            "详情：is.xyz.mpv activity not found", 2_345
        )

        val reloaded = Store(RuntimeEnvironment.getApplication())
        val events = reloaded.traces()
        assertEquals(2, events.size)
        assertEquals("播放", events[0].area)
        assertEquals(TraceStatus.ERROR, events[0].status)
        assertEquals(2_345L, events[0].elapsedMs)
        assertEquals("导入", events[1].area)
        assertTrue(events[1].details.contains("#26312812"))
    }

    @Test
    fun clearingDiagnosticsDoesNotRemoveSavedContent() {
        val store = Ctl.store!!
        store.upsert(LibItem(id = "", kind = ItemKind.VIDEO, title = "保留的视频", bvid = "BV1KEEP"))
        store.trace("播放", "请求", TraceStatus.INFO, "开始播放")
        store.clearDiagnostics()
        assertTrue(store.traces().isEmpty())
        assertTrue(store.items().any { it.bvid == "BV1KEEP" })
    }
}
