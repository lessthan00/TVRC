package tvrc.core.test

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import tvrc.core.bili.*
import java.io.IOException

class VideoPartTest {
    @Test
    fun androidMediaSessionPackageHeadersAreRecognized() {
        val dump = """
            Sessions Stack - 1 sessions:
              is.xyz.mpv/mpv (userId=0)
                package=is.xyz.mpv
                active=true
                state=PlaybackState {state=3, position=100}
        """.trimIndent()
        assertEquals(3, tvrc.core.media.MediaSessionProbe.parse(dump, "is.xyz.mpv")?.state)
    }
    @Test
    fun selectedPartUsesItsOwnCidAndRejectsForeignCid() {
        val http = FakeHttpText()
        http.stub("https://api.bilibili.com/x/web-interface/view", """{"data":{"cid":11,"pages":[{"cid":11},{"cid":22}]}}""")
        http.stub("https://api.bilibili.com/x/player/playurl", """{"data":{"durl":[{"url":"https://cdn/part2.mp4"}]}}""")
        val resolver = RealVideoUrlResolver(http)
        assertEquals("https://cdn/part2.mp4", resolver.resolve("BV1dW411e7Wd", 22L))
        assertTrue(http.requestedUrls.last().contains("cid=22"))
        assertThrows(IOException::class.java) { resolver.resolve("BV1dW411e7Wd", 999L) }
    }

    @Test
    fun collectionAndNewShareLinksAreRecognized() {
        assertEquals(Source.Season(123, 456), SourceParser.parse("https://space.bilibili.com/123/lists/456?type=season"))
        assertEquals(Source.Season(123, 456), SourceParser.parse("https://www.bilibili.com/list/123?sid=456"))
        assertEquals(Source.Medialist(123, 456), SourceParser.parse("https://www.bilibili.com/medialist/play/123?business=space_collection&business_id=456"))
        assertTrue(SourceParser.parse("https://bili2233.cn/abc") is Source.ShortLink)
    }
}
