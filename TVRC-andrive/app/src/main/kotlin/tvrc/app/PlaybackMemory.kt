package tvrc.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** 播放偏好与断点独立存储，旧 library/config 无需改写。进度按 BV + CID 隔离。 */
class PlaybackMemory(context: Context) {
    private val prefs = context.getSharedPreferences("playback", Context.MODE_PRIVATE)
    init {
        if (prefs.contains("webVideoEndpoint")) prefs.edit().remove("webVideoEndpoint").apply()
    }

    var autoResume: Boolean
        get() = prefs.getBoolean("autoResume", true)
        set(value) { prefs.edit().putBoolean("autoResume", value).commit() }
    var stopped: Boolean
        get() = prefs.getBoolean("stopped", false)
        set(value) { prefs.edit().putBoolean("stopped", value).commit() }
    var fallbackId: String
        get() = prefs.getString("fallback", "").orEmpty()
        set(value) { prefs.edit().putString("fallback", value).commit() }
    var randomFavorites: Boolean
        get() = prefs.getBoolean("randomFavorites", false)
        set(value) { prefs.edit().putBoolean("randomFavorites", value).commit() }

    fun key(item: LibItem): String = (item.bvid ?: item.id) + ":" + (item.cid ?: 0)
    fun position(item: LibItem): Long = if (autoResume) prefs.getLong("pos-" + key(item), 0L) else 0L
    fun savePosition(item: LibItem, position: Long) {
        if (item.kind == ItemKind.VIDEO && position >= 0)
            prefs.edit().putLong("pos-" + key(item), position).commit()
    }
    @Synchronized fun saveQueue(items: List<LibItem>, repeat: Boolean, reason: String) {
        prefs.edit().putString("queue", JSONArray(items.map { it.toJson() }).toString())
            .putBoolean("repeat", repeat).putString("reason", reason).commit()
    }
    fun queue(): List<LibItem> = runCatching {
        val a = JSONArray(prefs.getString("queue", "[]"))
        (0 until a.length()).map { LibItem.fromJson(a.getJSONObject(it)) }.filterNot { it.isWebPage }
    }.getOrDefault(emptyList())
    fun repeat(): Boolean = prefs.getBoolean("repeat", false)
    fun setRepeat(repeat: Boolean) { prefs.edit().putBoolean("repeat", repeat).commit() }
    fun resumeEntries(): Map<String, Long> = prefs.all.entries
        .filter { it.key.startsWith("pos-") && it.value is Long && (it.value as Long) > 0L }
        .associate { it.key.removePrefix("pos-") to (it.value as Long) }
    fun reason(): String = prefs.getString("reason", "manual").orEmpty()
    fun clearQueue() { prefs.edit().remove("queue").commit() }
}
