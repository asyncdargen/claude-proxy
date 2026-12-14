package org.claudeproxy.model

import kotlinx.serialization.Serializable
import java.time.Instant

/** Permissions a user can hold (directly, via roles). */
enum class Permission {
    PROXY_USE,          // may route requests through the proxy
    STATS_VIEW_OWN,     // may view only their own usage statistics
    STATS_RESET_OWN,    // may reset their own stats (resets daily spend — can bypass a limit)
    ACCOUNTS_OWN_MANAGE,// may manage their own personal accounts (tried before the global pool)
    ACCOUNTS_ORDER_TOGGLE,// may switch whether their personal accounts or the global pool are tried first
    POOL_GLOBAL_USE,    // may route requests through the shared (global) account pool
    ROUTING_USE,        // may use the OpenAI/Anthropic API routing gateways + manage routing tokens
    CHAT_USE,           // may use the built-in chat UI (conversations, attachments, memory)
    STATS_VIEW_RECENT,  // may view the list of recent requests (pool-wide)
    STATS_VIEW_ACCOUNTS,// may see which account each request/stat came from
    ACCOUNTS_VIEW,      // may view upstream accounts + their limits
    STATS_VIEW,         // full statistics (implies recent + accounts + graphs)
    STATS_VIEW_WINDOW_ATTRIBUTION, // named users' shared-account quota estimates; independent of STATS_VIEW
    ACCOUNTS_MANAGE,    // may create/edit/delete upstream accounts
    USERS_MANAGE,       // may create/edit/delete users and roles
    ADMIN;              // superuser: implies everything

    companion object {
        fun fromString(s: String): Permission? = entries.firstOrNull { it.name == s }
    }
}

/** One permission as the admin UI shows it: a human label, one line on what it allows, and a section. */
@Serializable
data class PermissionInfo(val name: String, val label: String, val description: String, val category: String)

/**
 * The catalogue behind the permission editor. Served by `GET /api/permissions` so the UI never
 * hardcodes enum names; every [Permission] must have an entry (guarded by a test).
 */
object PermissionCatalog {
    const val DATAPATHS = "Datapaths"
    const val STATISTICS = "Statistics"
    const val ACCOUNTS = "Accounts"
    const val ADMINISTRATION = "Administration"
    val CATEGORIES = listOf(DATAPATHS, STATISTICS, ACCOUNTS, ADMINISTRATION)

    private fun p(perm: Permission, label: String, description: String, category: String) =
        PermissionInfo(perm.name, label, description, category)

    val entries: List<PermissionInfo> = listOf(
        p(Permission.PROXY_USE, "Claude Code proxy", "Send Claude Code requests through the proxy with a cxp_ token.", DATAPATHS),
        p(Permission.ROUTING_USE, "API routing", "Use the OpenAI/Anthropic-compatible gateways and manage cxr_ tokens.", DATAPATHS),
        p(Permission.CHAT_USE, "Built-in chat", "Use the chat page: conversations, attachments and memory.", DATAPATHS),
        p(Permission.POOL_GLOBAL_USE, "Shared pool", "Route through the shared account pool, not only personal accounts.", DATAPATHS),
        p(Permission.STATS_VIEW_OWN, "Own statistics", "See their own spend, tokens and requests.", STATISTICS),
        p(Permission.STATS_RESET_OWN, "Reset own statistics", "Clear their own usage history, which also resets today's spend.", STATISTICS),
        p(Permission.STATS_VIEW_RECENT, "Recent requests", "See the pool-wide list of recent requests.", STATISTICS),
        p(Permission.STATS_VIEW_ACCOUNTS, "Account attribution", "See which upstream account served each request.", STATISTICS),
        p(Permission.STATS_VIEW, "Full statistics", "All pool statistics and charts, including recent requests and accounts.", STATISTICS),
        p(Permission.STATS_VIEW_WINDOW_ATTRIBUTION, "Window attribution", "See per-user estimates of shared account quota use.", STATISTICS),
        p(Permission.ACCOUNTS_OWN_MANAGE, "Personal accounts", "Add and manage their own upstream accounts.", ACCOUNTS),
        p(Permission.ACCOUNTS_ORDER_TOGGLE, "Routing order", "Choose whether personal accounts or the shared pool are tried first.", ACCOUNTS),
        p(Permission.ACCOUNTS_VIEW, "View accounts", "See shared upstream accounts and their limits.", ACCOUNTS),
        p(Permission.ACCOUNTS_MANAGE, "Manage accounts", "Create, edit and delete shared accounts and account groups.", ACCOUNTS),
        p(Permission.USERS_MANAGE, "Manage users", "Create, edit and delete users and roles.", ADMINISTRATION),
        p(Permission.ADMIN, "Administrator", "Everything, including every account group and runtime settings.", ADMINISTRATION),
    )
}

/** How an upstream account authenticates to Anthropic. */
enum class AccountType {
    OAUTH,         // access_token + refresh_token, auto-refreshed
    OAUTH_STATIC,  // access_token only (no refresh), works until expiry
    API_KEY;       // static x-api-key

    companion object {
        fun fromString(s: String): AccountType? = entries.firstOrNull { it.name.equals(s, ignoreCase = true) }
    }
}

/** Request profile for API-key credentials. Billing scope itself is determined by the key/workspace. */
enum class ApiKeyMode {
    ANTHROPIC_API, AGENT_SDK, CLAUDE_CODE;

    companion object {
        fun fromString(s: String?): ApiKeyMode? = entries.firstOrNull { it.name.equals(s, ignoreCase = true) }
    }
}

/**
 * Subscription plan of an account. Since 2026-10-30 Anthropic sells Pro, **Max** (the former
 * "Max 5x") and **Ultra** (the former "Max 20x"); a verified Ultra account has no 5-hour window at
 * all, only the weekly one. The weights exist only to read pool headroom — how many Pro-sized
 * windows an account is worth — and never steer selection on their own: the 5-hour multiplier
 * is the plan's session allowance, the weekly one its quota (Ultra's weekly is 10× Pro, not 20×).
 * [NONE] is "not a subscription / unknown", weighted like Pro so it still counts once.
 */
enum class AccountKind(val fiveHourWeight: Double, val weeklyWeight: Double) {
    NONE(1.0, 1.0),
    PRO(1.0, 1.0),
    MAX(5.0, 5.0),
    ULTRA(20.0, 10.0);

    companion object {
        fun fromString(s: String?): AccountKind? = entries.firstOrNull { it.name.equals(s?.trim(), ignoreCase = true) }

        /** What a legacy capacity coefficient (×1 / ×5 / ×20) meant, for the one-time migration. */
        fun fromLegacyCoefficient(coefficient: Double): AccountKind = when {
            coefficient >= 15.0 -> ULTRA
            coefficient >= 3.0 -> MAX
            else -> PRO
        }
    }
}

/** Outbound proxy an account's upstream traffic goes through. SOCKS5 resolves names on the proxy. */
enum class ProxyType {
    NONE, HTTP, SOCKS5;

    companion object {
        fun fromString(s: String?): ProxyType? = entries.firstOrNull { it.name.equals(s?.trim(), ignoreCase = true) }
    }
}

/** How an API key is presented upstream: Anthropic's `x-api-key`, or a bearer token for gateways that want one. */
enum class ApiAuthStyle {
    X_API_KEY, BEARER;

    companion object {
        fun fromString(s: String?): ApiAuthStyle? = entries.firstOrNull { it.name.equals(s?.trim(), ignoreCase = true) }
    }
}

enum class AccountHealth { OK, REFRESH_FAILED, DEAD }

enum class LimitStatus { ALLOWED, ALLOWED_WARNING, REJECTED, UNKNOWN }

/** Rolling limit windows Anthropic exposes for subscription accounts. */
enum class WindowKind(val code: String, val label: String) {
    FIVE_HOUR("5h", "5-hour"),
    WEEKLY("7d", "weekly");

    companion object {
        fun fromCode(s: String): WindowKind? = entries.firstOrNull { it.code == s }
    }
}

// ---- API DTOs ----

@Serializable
data class UserLimitsDto(
    val dailyCostLimit: Double? = null,
    val dailyRoutingCostLimit: Double? = null,
    val dailyChatCostLimit: Double? = null,
    val dailyTotalCostLimit: Double? = null,
)

@Serializable
data class UserDto(
    val id: Int,
    val username: String,
    val enabled: Boolean,
    val roles: List<String>,
    val permissions: List<String>,
    // ids of account-groups this user may route through (empty = only ungrouped accounts,
    // unless the user is an admin, who may use everything)
    val allowedGroups: List<Int> = emptyList(),
    val allGroups: Boolean = false,
    // EFFECTIVE per-day spend limit in USD (individual override, else the roles'); null = unlimited.
    // The individual overrides alone are in individualLimits.
    val dailyCostLimit: Double? = null,
    // effective per-day spend limit in USD for the OpenAI/Anthropic routing gateways; null = unlimited.
    // Tracked separately from dailyCostLimit — routing spend is metered against this one.
    val dailyRoutingCostLimit: Double? = null,
    // effective per-day spend limit in USD for the built-in chat UI; null = unlimited. Metered separately
    // again, so a chat session can't eat the quota Claude Code runs on (and vice versa).
    val dailyChatCostLimit: Double? = null,
    // effective per-day spend limit in USD over proxy + routing + chat combined; null = unlimited.
    // Applies on top of the three above — a request has to pass both its source's limit and this one.
    val dailyTotalCostLimit: Double? = null,
    // permissions granted to this user directly, on top of their roles
    val extraPermissions: List<String> = emptyList(),
    // groups reachable through roles + allowedGroups (the individual ones); null = every group
    val effectiveGroups: List<Int>? = null,
    // the user's own limit overrides (users.daily_*_cost_limit); null = defer to the roles
    val individualLimits: UserLimitsDto = UserLimitsDto(),
    // routing preference: true = try the global pool before personal accounts (default false = personal first)
    val preferGlobalPool: Boolean = false,
    // admin-set, lower-cased; only used to link a first SSO login (OIDC_LINK_BY_EMAIL)
    val email: String? = null,
    // true once an external (OIDC) identity is linked to this user
    val ssoLinked: Boolean = false,
    // usage since the start of the current UTC day
    val todayCost: Double = 0.0,
    // routing spend (source=routing) since the start of the current UTC day
    val todayRoutingCost: Double = 0.0,
    // chat spend (source=chat) since the start of the current UTC day
    val todayChatCost: Double = 0.0,
    // proxy + routing + chat since the start of the current UTC day (what dailyTotalCostLimit meters)
    val todayTotalCost: Double = 0.0,
    val todayInputTokens: Long = 0,
    val todayOutputTokens: Long = 0,
)

@Serializable
data class AccountGroupDto(
    val id: Int,
    val name: String,
    val accountCount: Int,
    val createdAt: String,
)

@Serializable
data class WindowLimitDto(
    val usageFraction: Double?,
    val remaining: Double?,
    val limitTotal: Double?,
    val resetAt: String?,
    val status: String?,
    val updatedAt: String?,
    // only for readings relayed from another claude-proxy: the observation is too old to trust
    val stale: Boolean = false,
)

/**
 * What another claude-proxy reports for the key an API-key account holds (see
 * [org.claudeproxy.accounts.UpstreamQuota]): its next-candidate windows, the daily USD cap it
 * puts on the key, and every account the key can reach there.
 */
@Serializable
data class UpstreamQuotaDto(
    // last successful read (null = never) and last attempt; error is the last attempt's failure
    val fetchedAt: String?,
    val checkedAt: String,
    val error: String? = null,
    // proxy | routing — which of the other side's datapaths the key belongs to
    val source: String? = null,
    val fiveHour: WindowLimitDto? = null,
    val weekly: WindowLimitDto? = null,
    val availableAccounts: Int = 0,
    val totalAccounts: Int = 0,
    val daily: UpstreamDailyDto? = null,
    val accounts: List<UpstreamSubAccountDto> = emptyList(),
)

@Serializable
data class UpstreamDailyDto(
    val usedUsd: Double,
    val limitUsd: Double?,   // null = no cap for this source
    val exhausted: Boolean,
    val resetAt: String?,
    val totalUsedUsd: Double? = null,
    val totalLimitUsd: Double? = null,
)

@Serializable
data class UpstreamSubAccountDto(
    val name: String? = null,
    val scope: String? = null,  // personal | shared, from the key owner's point of view
    val available: Boolean,
    val next: Boolean,          // the account the other side would pick next
    val plan: String? = null,   // pro | max | ultra (null = unknown or no plan)
    val type: String? = null,   // subscription | api_key | proxy
    val fiveHour: WindowLimitDto? = null,
    val weekly: WindowLimitDto? = null,
)

/** Paid usage credits ("extra usage") on an account — see [OverageState]. */
@Serializable
data class OverageDto(
    val status: String?,
    val inUse: Boolean,
    val utilization: Double?,
    val monthlyUtilization: Double?,
    val channelUtilization: Double?,
    val resetAt: String?,
    val disabledReason: String?,
    val weeklyWithOverage: Double?,
)

/** Grace allowance on top of a saturated window — see [GraceState]. */
@Serializable
data class GraceDto(
    val status: String?,
    val fiveHourUtilization: Double?,
    val weeklyUtilization: Double?,
)

@Serializable
data class AccountDto(
    val id: Int,
    val name: String,
    val type: String,
    val apiKeyMode: String = "CLAUDE_CODE",
    // API keys only: a custom Anthropic-compatible upstream (null = api.anthropic.com) and how the
    // key is presented to it
    val baseUrl: String? = null,
    val apiAuthStyle: String = "X_API_KEY",
    val groupId: Int?,
    // null = global (shared pool); otherwise the owning user's id (personal account)
    val ownerId: Int? = null,
    // ISO instant a personal account is lent to the shared pool until (null = not shared)
    val sharedUntil: String? = null,
    val priority: Int,
    val threshold: Double,
    val kind: String = "NONE",
    val enabled: Boolean,
    // opt-in fallback: keep using this account past its threshold when all accounts are saturated
    val overThreshold: Boolean = false,
    // may serve from paid usage credits (off = never routed into credits)
    val allowCredits: Boolean = false,
    val health: String,
    // live limit state per window (nullable when never observed)
    val fiveHour: WindowLimitDto?,
    val weekly: WindowLimitDto?,
    // paid usage credits + grace allowance, when the upstream reports them (null = never seen)
    val overage: OverageDto? = null,
    val grace: GraceDto? = null,
    // usage fraction driving selection (max across windows), 0..1
    val usageFraction: Double?,
    val rateLimitedUntil: String?,
    val effectiveRemaining: Double?, // kind-weighted remaining capacity (null for API keys)
    // false = upstream reports no 5-hour window for this account (a verified Ultra plan)
    val fiveHourLimited: Boolean = true,
    // outbound proxy, password never included (null = direct / the deployment-wide proxy)
    val proxy: AccountProxyDto? = null,
    // cumulative counters for this account (all-time)
    val totalInputTokens: Long,
    val totalOutputTokens: Long,
    val totalCacheReadTokens: Long,
    val totalCacheWriteTokens: Long,
    val totalCost: Double,
    val totalRequests: Long,
    val deviceId: String?,
    val accountUuid: String? = null,
    val createdAt: String,
    // newest limit observation for this subscription (probe or live traffic), across windows;
    // null for API keys (no windows) and for accounts never measured
    val limitsUpdatedAt: String? = null,
    // owner's username — only filled by the admin "all personal accounts" listing
    val ownerName: String? = null,
    // API keys of another claude-proxy only: that side's quotas for the key
    val upstream: UpstreamQuotaDto? = null,
)

@Serializable
data class AccountProxyDto(
    val type: String,
    val host: String,
    val port: Int,
    val username: String? = null,
    val hasPassword: Boolean = false,
)

@Serializable
data class ProxyTokenDto(
    val id: Int,
    val name: String,
    val userId: Int,
    val createdAt: String,
    val lastUsedAt: String?,
    // full token value only returned once, at creation time
    val token: String? = null,
    // static system prompt (routing tokens only; null for proxy tokens / unset)
    val systemPrompt: String? = null,
    // off = the token no longer authenticates, without being revoked
    val enabled: Boolean = true,
    // model that replaces whatever the client asks for (proxy tokens only; null = client's choice)
    val defaultModel: String? = null,
    // service token: window attribution shows its spend separately from the owner's
    val service: Boolean = false,
)

@Serializable
data class PoolStatsDto(
    val totalAccounts: Int,
    val healthyAccounts: Int,
    val activeAccountId: Int?,
    val totalEffectiveRemaining: Double,   // Σ kind-weighted remaining (5-hour), subscriptions only
    val totalEffectiveCapacity: Double,    // Σ kind weight
    // same, for the weekly window — drives the "Pool headroom" card subtitle
    val totalWeeklyRemaining: Double,
    val totalWeeklyCapacity: Double,
    // pool-wide counters (all-time)
    val totalInputTokens: Long,
    val totalOutputTokens: Long,
    val totalCacheReadTokens: Long,
    val totalCacheWriteTokens: Long,
    val totalCost: Double,
    val totalRequests: Long,
    // nearest reset times across the pool, per window
    val nextFiveHourReset: String?,
    val nextWeeklyReset: String?,
    // requests being streamed from Anthropic right now, by datapath. Scoped like the rest of the
    // payload: pool-wide view = everyone, personal view = that user's own.
    val activeProxySessions: Int = 0,
    val activeRoutingSessions: Int = 0,
    // Which order the pool drains its accounts in — `PRIORITY` or `DEADLINE`. Reported rather
    // than inferred: a dashboard that draws a drain order has no other way to know which rule
    // produced it, and one drawn under the wrong rule is worse than none at all.
    val selectionStrategy: String = "PRIORITY",
    val accounts: List<AccountDto>,
)

/** Live limit state for a single rolling window. */
data class WindowLimit(
    // Anthropic reports usage directly as a 0..1 `utilization` fraction (subscription).
    val utilization: Double? = null,
    // API-key style limits report remaining/limit instead.
    val remaining: Double? = null,
    val limitTotal: Double? = null,
    val resetAt: Instant? = null,
    val status: LimitStatus = LimitStatus.UNKNOWN,
    val updatedAt: Instant? = null,
) {
    /** Usage fraction 0..1: prefer the reported utilization, else derive from remaining/limit. */
    fun usageFraction(): Double? {
        utilization?.let { return it.coerceIn(0.0, 1.0) }
        val r = remaining ?: return null
        val t = limitTotal ?: return null
        if (t <= 0.0) return null
        return (1.0 - (r / t)).coerceIn(0.0, 1.0)
    }

    fun isEmpty(): Boolean =
        utilization == null && remaining == null && limitTotal == null && resetAt == null && status == LimitStatus.UNKNOWN
}

/**
 * Paid usage credits — Anthropic's "extra usage". With credits enabled, a subscription that has
 * exhausted its 5h/7d window keeps serving and the overflow is charged as money against a
 * monthly credit budget. Read-only here: the proxy reports it so an operator can see an account
 * spending real money, and so a weekly window pinned at 100% is recognisable as "still working
 * on credits" rather than "dead until the reset".
 */
data class OverageState(
    /** raw `overage-status`: "allowed" when credits are usable, "rejected" when they are not */
    val status: String? = null,
    /** this response was served from credits rather than the subscription */
    val inUse: Boolean = false,
    /**
     * 0..1 of the credit allowance consumed (`overage-utilization`). This is the figure live
     * traffic actually carries; the monthly/channel pair below is reported only on some accounts.
     */
    val utilization: Double? = null,
    /** 0..1 of the monthly credit budget consumed */
    val monthlyUtilization: Double? = null,
    /** 0..1 of the per-channel credit budget consumed */
    val channelUtilization: Double? = null,
    /** when the credit period rolls over */
    val resetAt: Instant? = null,
    /** why credits are off: "free" | "preference" | "extra_usage_disabled" | "network_error" */
    val disabledReason: String? = null,
    /** weekly utilization *including* credits (`7d_oi`), which can exceed the plain 7d reading */
    val weeklyWithOverage: Double? = null,
    val updatedAt: Instant? = null,
) {
    fun isEmpty(): Boolean = status == null && !inUse && utilization == null && monthlyUtilization == null &&
        channelUtilization == null && resetAt == null && disabledReason == null && weeklyWithOverage == null

    /** How much of the credit allowance is gone, from whichever figure the upstream reported. */
    fun spentFraction(): Double? = monthlyUtilization ?: utilization
}

/**
 * A grace allowance Anthropic grants on top of a saturated window — a soft landing rather than
 * a hard stop. Surfaced for visibility only; unlike credits it costs nothing.
 */
data class GraceState(
    val status: String? = null,
    val fiveHourUtilization: Double? = null,
    val weeklyUtilization: Double? = null,
) {
    fun isEmpty(): Boolean = status == null && fiveHourUtilization == null && weeklyUtilization == null

    /** Grace is only interesting once something is actually being drawn from it. */
    fun active(): Boolean = (fiveHourUtilization ?: 0.0) > 0.0 || (weeklyUtilization ?: 0.0) > 0.0
}

/** Immutable snapshot of an account's live limit state across all windows. */
data class LimitState(
    val windows: Map<WindowKind, WindowLimit> = emptyMap(),
    val rateLimitedUntil: Instant? = null,
    val updatedAt: Instant? = null,
    val overage: OverageState? = null,
    val grace: GraceState? = null,
) {
    fun window(kind: WindowKind): WindowLimit? = windows[kind]

    /** Usage fraction that drives selection: the max across known windows. */
    fun usageFraction(): Double? =
        windows.values.mapNotNull { it.usageFraction() }.maxOrNull()
}
