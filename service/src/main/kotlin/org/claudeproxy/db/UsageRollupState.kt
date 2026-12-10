package org.claudeproxy.db

import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.Transaction
import org.jetbrains.exposed.sql.deleteAll
import org.jetbrains.exposed.sql.insertIgnore
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.update
import org.jetbrains.exposed.sql.upsert
import org.jetbrains.exposed.sql.vendors.PostgreSQLDialect
import org.jetbrains.exposed.sql.vendors.currentDialect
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

        // Older versions only write usage_events. Their mutations, account FK cascades and
        // late inserts must invalidate the rollup in the transaction that changes the events.
        if (db.dialect is PostgreSQLDialect) {
            // PgJDBC sets the session zone to the JVM zone used for its timestamp parameters.
            exec("""
                CREATE FUNCTION invalidate_usage_rollup() RETURNS trigger LANGUAGE plpgsql AS ${'$'}${'$'}
                DECLARE previous_through text;
                BEGIN
                    IF current_setting('claudeproxy.rollup_invalidated', true) = '1' THEN
                        RETURN NULL;
                    END IF;
                    IF TG_OP = 'INSERT' THEN
                        SELECT value INTO previous_through FROM settings WHERE key = '$THROUGH' FOR KEY SHARE;
                        IF previous_through = '' OR NEW.ts >=
                            (NULLIF(previous_through, '')::timestamptz AT TIME ZONE current_setting('TimeZone')) THEN
                            RETURN NULL;
                        END IF;
                    END IF;

                    SELECT value INTO previous_through FROM settings WHERE key = '$THROUGH' FOR NO KEY UPDATE;
                    IF previous_through <> '' THEN
                        UPDATE settings SET value = '' WHERE key = '$THROUGH';
                        DELETE FROM usage_hourly;
                    END IF;
                    PERFORM set_config('claudeproxy.rollup_invalidated', '1', true);
                    RETURN NULL;
                END;
                ${'$'}${'$'}
            """.trimIndent())
            // Acquire the watermark after the legacy app has finished taking account/event locks.
            // An append's key-share lock fences the rollup scan without blocking other appends.
            exec("""
                CREATE CONSTRAINT TRIGGER usage_events_invalidate_rollup
                AFTER INSERT OR UPDATE OR DELETE ON usage_events
                DEFERRABLE INITIALLY DEFERRED
                FOR EACH ROW EXECUTE FUNCTION invalidate_usage_rollup()
            """.trimIndent())
        } else {
            for (event in listOf("INSERT", "UPDATE", "DELETE")) {
                val cutoff = if (event == "INSERT") " AND NEW.ts < substr(value, instr(value, '|') + 1)" else ""
                exec("""
                    CREATE TRIGGER usage_events_invalidate_rollup_${event.lowercase()}
                    AFTER $event ON usage_events FOR EACH ROW
                    WHEN EXISTS (SELECT 1 FROM settings WHERE key = '$THROUGH' AND value <> ''$cutoff)
                    BEGIN
                        UPDATE settings SET value = '' WHERE key = '$THROUGH';
                        DELETE FROM usage_hourly;
                END;
                """.trimIndent())
            }
        }
    }

    fun through(): Instant? = setting().singleOrNull()?.get(Settings.value)?.takeIf(String::isNotEmpty)
        ?.let { Instant.parse(it.substringBefore('|')) }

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
        // SQLite compares the same local timestamp text that Exposed binds in event range queries.
        val watermark = if (currentDialect is PostgreSQLDialect) instant.toString()
        else "$instant|${UsageEvents.ts.columnType.notNullValueToDB(instant)}"
        Settings.update({ Settings.key eq THROUGH }) { it[value] = watermark }
    }

    /** Drop coverage and cached rows while the caller holds the rollup lock. */
    fun invalidate() {
        Settings.update({ Settings.key eq THROUGH }) { it[value] = "" }
        UsageHourly.deleteAll()
    }

    private fun setting() = Settings.selectAll().where { Settings.key eq THROUGH }
}
