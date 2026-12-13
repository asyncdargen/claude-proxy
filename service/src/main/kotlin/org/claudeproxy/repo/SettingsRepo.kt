package org.claudeproxy.repo

import org.claudeproxy.db.Settings
import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.deleteWhere
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction
import org.jetbrains.exposed.sql.upsert
import java.util.concurrent.ConcurrentHashMap

/** Admin-tunable key/value settings: job status rows and the runtime overrides (config/RuntimeSettings). */
object SettingsRepo {
    @Volatile
    private var cache: ConcurrentHashMap<String, String>? = null

    private fun all(): ConcurrentHashMap<String, String> {
        cache?.let { return it }
        val loaded = transaction {
            ConcurrentHashMap(Settings.selectAll().associate { it[Settings.key] to it[Settings.value] })
        }
        cache = loaded
        return loaded
    }

    fun get(key: String): String? = all()[key]

    fun set(key: String, value: String) {
        transaction { Settings.upsert { it[Settings.key] = key; it[Settings.value] = value } }
        all()[key] = value
    }

    fun delete(key: String) {
        transaction { Settings.deleteWhere { Settings.key eq key } }
        all().remove(key)
    }

    /** Drops the cache — a (re)connected database has its own rows. */
    fun invalidate() { cache = null }
}
