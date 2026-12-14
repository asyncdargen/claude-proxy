package org.claudeproxy.accounts

import org.claudeproxy.model.AccountHealth
import org.claudeproxy.model.AccountType
import org.claudeproxy.model.LimitState
import java.time.Instant
import kotlin.test.*

class UpstreamQuotaTest {
    @AfterTest fun cleanup() = UpstreamQuota.clear()

    @Test fun `usage url sits at the origin whichever datapath the key is aimed at`() {
        val want = "https://p.example.com/gateway/v1/usage?attribution=summary"
        for (base in listOf("https://p.example.com/gateway", "https://p.example.com/gateway/", "https://p.example.com/routing/anthropic",
            "https://p.example.com/routing/openai/v1", "https://p.example.com", "https://p.example.com/v1")) {
            assertEquals(want, UpstreamQuota.usageUrl(base), base)
        }
        assertEquals("https://p.example.com:8443/cp/gateway/v1/usage?attribution=summary", UpstreamQuota.usageUrl("https://p.example.com:8443/cp/gateway"))
        assertNull(UpstreamQuota.usageUrl("not a url"))
    }

    private fun key(apiKey: String, baseUrl: String?) = AccountRuntime(
        id = 7, name = "k", type = AccountType.API_KEY, groupId = null, ownerId = null, priority = 1, threshold = 0.9,
        enabled = true, overThreshold = false, health = AccountHealth.OK, deviceId = null,
        secret = AccountSecret(apiKey = apiKey), limit = LimitState(), baseUrl = baseUrl,
    )

    @Test fun `only claude-proxy keys on a custom upstream are polled`() {
        assertTrue(UpstreamQuota.eligible(key("cxp_abc", "https://p.example.com/gateway")))
        assertTrue(UpstreamQuota.eligible(key("cxr_abc", "https://p.example.com/routing/anthropic")))
        assertFalse(UpstreamQuota.eligible(key("sk-ant-api03-x", "https://p.example.com/gateway")))
        assertFalse(UpstreamQuota.eligible(key("cxp_abc", null)))
    }

    @Test fun `snapshot becomes windows, the USD cap and sub-accounts with their plans`() {
        val now = Instant.now()
        val reset = now.epochSecond + 3600
        UpstreamQuota.put(7, UpstreamQuota.State(UpstreamQuota.Snapshot(
            source = "proxy", next_account_index = 1, available_accounts = 1,
            rate_limits = UpstreamQuota.Limits(five_hour = UpstreamQuota.Window(40.0, reset, now.epochSecond)),
            daily = UpstreamQuota.Daily(used_usd = 2.5, limit_usd = 10.0, resets_at = reset, total_used_usd = 3.0),
            accounts = listOf(
                UpstreamQuota.Account(scope = "shared", available = false, name = "a", plan = "ultra", type = "subscription"),
                UpstreamQuota.Account(scope = "shared", available = true, name = "b", plan = "max", type = "subscription",
                    rate_limits = UpstreamQuota.Limits(five_hour = UpstreamQuota.Window(40.0, reset, now.epochSecond))),
            )), now, now, null, 200))
        val dto = UpstreamQuota.dto(7, now)!!
        assertEquals(0.4, dto.fiveHour!!.usageFraction!!, 1e-9)
        assertFalse(dto.fiveHour!!.stale)
        assertEquals(10.0, dto.daily!!.limitUsd)
        assertEquals(listOf(false, true), dto.accounts.map { it.next })
        assertEquals(listOf("ultra", "max"), dto.accounts.map { it.plan })
        assertEquals(2, dto.totalAccounts)
        // an hour later without a successful read, the relayed numbers are marked stale
        assertTrue(UpstreamQuota.dto(7, now.plusSeconds(3600))!!.fiveHour!!.stale)
    }

    @Test fun `a failed read keeps the last snapshot and reports the error`() {
        val then = Instant.now().minusSeconds(120)
        UpstreamQuota.put(7, UpstreamQuota.State(UpstreamQuota.Snapshot(available_accounts = 2), then, Instant.now(), "usage endpoint answered 502", 502))
        val dto = UpstreamQuota.dto(7)!!
        assertEquals("usage endpoint answered 502", dto.error)
        assertEquals(2, dto.availableAccounts)
        assertEquals(then.toString(), dto.fetchedAt)
    }
}
