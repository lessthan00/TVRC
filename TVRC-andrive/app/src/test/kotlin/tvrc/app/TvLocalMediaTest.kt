package tvrc.app

import java.net.URI
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import tvrc.core.config.AppConfig

class TvLocalMediaTest {
    private val tv = AppConfig(tvHost = "192.168.1.50", tvPort = 5555)

    private fun source(path: String) = URI("tv-local", null, tv.tvHost, tv.tvPort, path, null, null).toASCIIString()

    @Test
    fun usbAndInternalPathsCanBePlayed() {
        for (path in listOf("/storage/AB12-CDEF/我的 影片.MKV", "/mnt/media_rw/AB12-CDEF/movie.mp4",
            "/storage/0123456789ABCDEF/movie.mp4", "/mnt/mnt_usb/sda1/movie.mp4",
            "/mnt/usb1/movie.mp4", "/sdcard/Movies/movie.mp4")) {
            assertEquals(URI("file", "", path, null).toASCIIString(), TvLocalMedia.playbackUrl(source(path), tv))
        }
    }

    @Test
    fun vendorUsbMountsAndSpacesSurviveScan() {
        val path = "/mnt/sda1/./中文 视频.MKV"
        val records = listOf("VOLUME:public:8,1 mounted 1234", path, path, "/mnt/USB1/a.mp4",
            "/mnt/usb_storage/b.mov", "/mnt/sda1/../private.mp4", "/mnt/sda1/truncated.mp4")
        assertEquals(listOf("/mnt/sda1/中文 视频.MKV", "/mnt/USB1/a.mp4", "/mnt/usb_storage/b.mov"),
            TvLocalMedia.videoPaths(records.joinToString("\u0000")))
    }

    @Test
    fun rejectsUnexpectedPathsAndAnotherTv() {
        assertNull(TvLocalMedia.playbackUrl(source("/storage/emulated/0/Private/movie.mp4"), tv))
        assertNull(TvLocalMedia.playbackUrl(source("/storage/AB12-CDEF/../movie.mp4"), tv))
        assertNull(TvLocalMedia.playbackUrl(source("/storage/AB12-CDEF/movie.txt"), tv))
        assertNull(TvLocalMedia.playbackUrl(source("/storage/AB12-CDEF/movie.mp4"), tv.copy(tvHost = "192.168.1.51")))
    }
}
