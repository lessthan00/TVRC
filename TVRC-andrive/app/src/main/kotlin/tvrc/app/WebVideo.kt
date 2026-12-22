package tvrc.app

import java.net.URI

internal object WebVideo {
    private val streamAddress = Regex("""http://[^\s/]+/[a-f0-9]{32}/(?:stream|metadata)[^\s]*""")
    fun redact(target: String): String =
        streamAddress.replace(target, "已隐藏的媒体地址")

    fun site(url: String): String? {
        val uri = runCatching { URI(url) }.getOrNull() ?: return null
        if (uri.scheme != "https" || uri.userInfo != null || uri.port !in listOf(-1, 443)) return null
        val host = uri.host?.lowercase() ?: return null
        fun matches(domain: String) = host == domain || host.endsWith(".$domain")
        return when {
            matches("douyin.com") -> "抖音"
            matches("iqiyi.com") || matches("iq.com") -> "爱奇艺"
            matches("youtube.com") || matches("youtu.be") -> "YouTube"
            else -> null
        }
    }

    fun directMedia(url: String): URI? {
        val uri = runCatching { URI(url) }.getOrNull() ?: return null
        if (uri.scheme !in setOf("http", "https") || uri.host == null || uri.userInfo != null) return null
        val extension = uri.path.substringAfterLast('.', "").lowercase()
        return uri.takeIf { extension in setOf("mp4", "mkv", "webm", "mov", "m3u8", "mpd") }
    }
}
