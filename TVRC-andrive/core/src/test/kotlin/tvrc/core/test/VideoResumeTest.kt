package tvrc.core.test

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import tvrc.core.http.*
import java.io.ByteArrayInputStream
import java.net.Socket

class VideoResumeTest {
    @Test
    fun truncatedVideoResumesAtExactOffsetWithoutDuplicatingBytes() {
        val ranges = mutableListOf<String?>()
        val fetcher = object : UpstreamFetcher {
            override fun open(url: String, requestHeaders: Map<String, String>, timeoutMs: Int): UpstreamResponse {
                ranges += requestHeaders["Range"]
                return if (ranges.size == 1) UpstreamResponse(200, emptyMap(), ByteArrayInputStream("abc".toByteArray()), 6)
                else UpstreamResponse(206, mapOf("content-range" to "bytes 3-5/6"), ByteArrayInputStream("def".toByteArray()), 3)
            }
        }
        MiniHttpServer(port = 0, bindAddress = "127.0.0.1", fetcher = fetcher,
            resolveVideo = { "https://cdn/video" }).use { server ->
            val port = server.start()
            Socket("127.0.0.1", port).use { socket ->
                socket.soTimeout = 5_000
                socket.getOutputStream().write("GET /video?bvid=BV1dW411e7Wd HTTP/1.0\r\n\r\n".toByteArray())
                val response = socket.getInputStream().readBytes().toString(Charsets.ISO_8859_1)
                assertEquals("abcdef", response.substringAfter("\r\n\r\n"))
            }
        }
        assertEquals(listOf(null, "bytes=3-"), ranges)
    }
}
