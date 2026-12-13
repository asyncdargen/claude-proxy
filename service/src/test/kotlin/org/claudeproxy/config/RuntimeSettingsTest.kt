package org.claudeproxy.config

import io.ktor.client.request.HttpRequestBuilder
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.claudeproxy.accounts.AccountSecret
import org.claudeproxy.accounts.SelectionStrategy
import org.claudeproxy.auth.freshDb
import org.claudeproxy.catalog.ModelCatalog
import org.claudeproxy.model.AccountType
import java.io.File
import java.time.Duration
import java.time.Instant
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RuntimeSettingsTest {
    private lateinit var db: File
    private val touchedProps = mutableListOf<String>()

    @BeforeTest fun setup() { db = freshDb() }

    @AfterTest fun teardown() {
        // Overrides live in a process-wide cache; never leak one into another test class.
        RuntimeSettings.all.forEach { runCatching { RuntimeSettings.reset(it) } }
        touchedProps.forEach { System.clearProperty(it) }
        db.delete()
    }

    private fun env(key: String, value: String) { System.setProperty(key, value); touchedProps += key }

    @Test fun `override beats env beats default`() {
        val s = RuntimeSettings.MODELS_REFRESH_HOURS
        assertEquals("6" to SettingSource.DEFAULT, RuntimeSettings.resolve(s))

        env(s.key, "2")
        assertEquals(2.0, RuntimeSettings.double(s))
        assertEquals(SettingSource.ENV, RuntimeSettings.resolve(s).second)

        RuntimeSettings.set(s, "12")
        assertEquals(12.0, RuntimeSettings.double(s))
        val dto = RuntimeSettings.describe(s)
        assertEquals("override", dto.source)
        assertEquals("2", dto.envValue)
        assertEquals("12.0", dto.override)

        RuntimeSettings.reset(s)
        assertEquals(2.0, RuntimeSettings.double(s))
        assertEquals("env", RuntimeSettings.describe(s).source)
    }

    @Test fun `env values are read leniently — clamped, garbage falls back`() {
        env("MODELS_REFRESH_HOURS", "0.01")
        assertEquals(0.25, RuntimeSettings.double(RuntimeSettings.MODELS_REFRESH_HOURS))
        env("LIMIT_PROBE_INTERVAL_SECONDS", "soon")
        assertEquals(1800L, RuntimeSettings.long(RuntimeSettings.LIMIT_PROBE_INTERVAL_SECONDS))
        env("ENABLE_LIMIT_PROBE", "FALSE")
        assertFalse(RuntimeSettings.bool(RuntimeSettings.ENABLE_LIMIT_PROBE))
        // the legacy "off" spelling still disables the sync
        env("PRICING_SYNC_URL", "off")
        assertNull(org.claudeproxy.catalog.PriceSync.url)
    }

    @Test fun `overrides are validated`() {
        fun bad(s: RuntimeSetting, v: String) = assertFailsWith<IllegalArgumentException> { RuntimeSettings.set(s, v) }
        bad(RuntimeSettings.ENABLE_MODELS_REFRESH, "maybe")
        bad(RuntimeSettings.LIMIT_PROBE_INTERVAL_SECONDS, "1.5")
        bad(RuntimeSettings.LIMIT_PROBE_INTERVAL_SECONDS, "5")
        bad(RuntimeSettings.MODELS_REFRESH_HOURS, "0.1")
        bad(RuntimeSettings.MODELS_REFRESH_HOURS, "NaN")
        bad(RuntimeSettings.SELECTION_STRATEGY, "RANDOM")
        bad(RuntimeSettings.PRICING_SYNC_URL, "file:///etc/passwd")
        bad(RuntimeSettings.LIMIT_PROBE_MODEL, "claude haiku")
        bad(RuntimeSettings.CLAUDE_CODE_USER_AGENT, "curl/8")
        bad(RuntimeSettings.LIMIT_PROBE_MODEL, "")
        // nothing was stored by the refused writes
        assertTrue(RuntimeSettings.list().all { it.override == null })

        RuntimeSettings.set(RuntimeSettings.ENABLE_MODELS_REFRESH, "off")
        assertEquals("false", RuntimeSettings.describe(RuntimeSettings.ENABLE_MODELS_REFRESH).override)
    }

    @Test fun `selection strategy override applies without a restart`() {
        SelectionStrategy.invalidate()
        assertEquals(SelectionStrategy.PRIORITY, SelectionStrategy.current())
        RuntimeSettings.set(RuntimeSettings.SELECTION_STRATEGY, "deadline")
        assertEquals(SelectionStrategy.DEADLINE, SelectionStrategy.current())
        RuntimeSettings.reset(RuntimeSettings.SELECTION_STRATEGY)
        assertEquals(SelectionStrategy.PRIORITY, SelectionStrategy.current())
    }

    @Test fun `models refresh loop honours the disabled flag and wakes when re-enabled`() = runTest {
        RuntimeSettings.set(RuntimeSettings.ENABLE_MODELS_REFRESH, "false")
        var calls = 0
        val clock = { Instant.ofEpochMilli(testScheduler.currentTime) }
        val job = backgroundScope.launch { ModelCatalog.refreshLoop(now = clock) { calls++ } }

        advanceTimeBy(Duration.ofHours(48).toMillis())
        runCurrent()
        assertEquals(0, calls, "disabled loop must not fetch")

        RuntimeSettings.set(RuntimeSettings.ENABLE_MODELS_REFRESH, "true")
        runCurrent()
        assertEquals(1, calls, "re-enabling wakes the loop at once")

        advanceTimeBy(Duration.ofHours(6).toMillis() + 1)
        runCurrent()
        assertEquals(2, calls)

        // a shorter interval applies to the running loop
        RuntimeSettings.set(RuntimeSettings.MODELS_REFRESH_HOURS, "1")
        advanceTimeBy(Duration.ofHours(1).toMillis() + 1)
        runCurrent()
        assertEquals(3, calls)

        RuntimeSettings.set(RuntimeSettings.ENABLE_MODELS_REFRESH, "false")
        advanceTimeBy(Duration.ofHours(24).toMillis())
        runCurrent()
        assertEquals(3, calls, "disabled again: no more fetches")
        job.cancel()
    }

    @Test fun `model listing presents the Claude Code identity for subscriptions only`() {
        val oauth = HttpRequestBuilder()
        ModelCatalog.listingHeaders(oauth, 7, AccountType.OAUTH, AccountSecret(accessToken = "sk-ant-oat-x"))
        assertEquals("cli", oauth.headers["x-app"])
        assertTrue(oauth.headers["User-Agent"]!!.startsWith("claude-cli/"))
        assertTrue(oauth.headers["anthropic-beta"]!!.contains("oauth-2025-04-20"))
        assertEquals("Bearer sk-ant-oat-x", oauth.headers["Authorization"])
        assertEquals("2023-06-01", oauth.headers["anthropic-version"])
        assertTrue(!oauth.headers["X-Claude-Code-Session-Id"].isNullOrBlank())

        RuntimeSettings.set(RuntimeSettings.CLAUDE_CODE_USER_AGENT, "claude-cli/9.9.9 (external, cli)")
        val again = HttpRequestBuilder()
        ModelCatalog.listingHeaders(again, 7, AccountType.OAUTH_STATIC, AccountSecret(accessToken = "t"))
        assertEquals("claude-cli/9.9.9 (external, cli)", again.headers["User-Agent"])

        val key = HttpRequestBuilder()
        ModelCatalog.listingHeaders(key, 8, AccountType.API_KEY, AccountSecret(apiKey = "sk-ant-api-x"))
        assertNull(key.headers["x-app"])
        assertNull(key.headers["X-Claude-Code-Session-Id"])
        assertEquals("sk-ant-api-x", key.headers["x-api-key"])
    }
}
