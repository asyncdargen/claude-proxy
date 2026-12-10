package org.claudeproxy.db

import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.Transaction
import org.jetbrains.exposed.sql.deleteAll
import org.jetbrains.exposed.sql.insertIgnore
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.update
import org.jetbrains.exposed.sql.upsert
import org.jetbrains.exposed.sql.vendors.PostgreSQLDialect
import java.time.Instant

/** An empty watermark means reads use raw events until the next rollup pass. */
internal object UsageRollupState {
    private const val THROUGH = "usage_rollup_through"
    private const val INSTALLED = "migrated:usage_rollup_invalidation"

    fun install(tx: Transaction) = with(tx) {
        if (Settings.insertIgnore { it[key] = INSTALLED; it[value] = "1" }.insertedCount == 0) return@with
        // Discard any rollup built before legacy writers participated in invalidation.
        Settings.upsert { it[key] = THROUGH; it[value] = "" }
        UsageHourly.deleteAll()

        // Older versions mutate only usage_events. Invalidate in their transaction too,
        // including DELETEs from the account FK cascade. Ordinary INSERTs need no trigger.
        if (db.dialect is PostgreSQLDialect) {
            exec("""
                CREATE FUNCTION invalidate_usage_rollup() RETURNS trigger LANGUAGE plpgsql AS ${'$'}${'$'}
                DECLARE previous_through text;
                BEGIN
                    SELECT value INTO previous_through FROM settings WHERE key = '$THROUGH' FOR UPDATE;
                    IF previous_through <> '' THEN
                        UPDATE settings SET value = '' WHERE key = '$THROUGH';
                        DELETE FROM usage_hourly;
                    END IF;
                    RETURN NULL;
                END;
                ${'$'}${'$'}
            """.trimIndent())
            exec("""
                CREATE TRIGGER usage_events_invalidate_rollup
                AFTER UPDATE OR DELETE ON usage_events
                FOR EACH STATEMENT EXECUTE FUNCTION invalidate_usage_rollup()
            """.trimIndent())
        } else {
            for (event in listOf("UPDATE", "DELETE")) {
                exec("""
                    CREATE TRIGGER usage_events_invalidate_rollup_${event.lowercase()}
                    AFTER $event ON usage_events FOR EACH ROW
                    WHEN EXISTS (SELECT 1 FROM settings WHERE key = '$THROUGH' AND value <> '')
                    BEGIN
                        UPDATE settings SET value = '' WHERE key = '$THROUGH';
                        DELETE FROM usage_hourly;
                END;
                """.trimIndent())
            }
        }
    }

    fun through(): Instant? = setting().singleOrNull()?.get(Settings.value)?.takeIf(String::isNotEmpty)?.let(Instant::parse)

    /** Serialize passes with invalidators across service instances before reading events. */
    fun lock(tx: Transaction) {
        if (tx.db.dialect is PostgreSQLDialect) {
            setting().forUpdate().single()
        } else {
            // SQLite has one writer. Start as a writer before establishing a read snapshot.
            tx.exec("UPDATE settings SET value = value WHERE key = '$THROUGH'")
        }
    }

    fun advance(instant: Instant) {
        Settings.update({ Settings.key eq THROUGH }) { it[value] = instant.toString() }
    }

    private fun setting() = Settings.selectAll().where { Settings.key eq THROUGH }
}
