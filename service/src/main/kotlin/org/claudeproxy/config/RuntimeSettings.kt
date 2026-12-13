package org.claudeproxy.config

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import org.claudeproxy.envOrProp
import org.claudeproxy.repo.SettingsRepo
import org.slf4j.LoggerFactory
import java.time.Duration
import java.time.Instant

enum class SettingType { BOOL, INT, DOUBLE, STRING }

/**
 * One operational knob. [key] doubles as the env var name, so `.env` and the admin page talk
 * about the same thing. Numbers carry their legal range: an override outside it is refused, an
 * env value outside it is clamped (that is what the loops did with their env reads before).
 */
data class RuntimeSetting(
    val key: String,
    val section: String,
    val type: SettingType,
    val default: String,
    val description: String,
    val min: Double? = null,
    val max: Double? = null,
    /** Allowed values of a STRING setting, matched case-insensitively; null = free text. */
    val choices: List<String>? = null,
    /** Extra check for a STRING value; returns the reason it is refused. */
    val check: ((String) -> String?)? = null,
)

enum class SettingSource { OVERRIDE, ENV, DEFAULT }

@Serializable
data class RuntimeSettingDto(
    val key: String,
    val section: String,
    val type: String,
    val description: String,
    val default: String,
    val envValue: String? = null,
    val override: String? = null,
    val effective: String,
    val source: String,
    val min: Double? = null,
    val max: Double? = null,
    val choices: List<String>? = null,
)

/**
 * Settings an admin can change while the service runs. Effective value: the admin override (a
 * `settings` row `runtime:<KEY>`) if there is one, else the env var, else the default.
 *
 * Read on every use, never captured at start — that is the whole point. The background loops
 * re-read their interval each iteration and park on [awaitChange] while disabled, so switching
 * a job back on starts it within the second rather than after a restart.
 *
 * Only knobs that are safe to flip live belong here: no secrets, no DB/bind/OIDC config.
 */
object RuntimeSettings {
    private val log = LoggerFactory.getLogger("RuntimeSettings")
    private const val PREFIX = "runtime:"
    private const val MAX_STRING = 256

    const val SECTION_PROBE = "Limit probe"
    const val SECTION_MODELS = "Model catalogue"
    const val SECTION_PRICING = "Pricing sync"
    const val SECTION_ROUTING = "Routing & identity"
    const val SECTION_HOUSEKEEPING = "Housekeeping"

    val ENABLE_LIMIT_PROBE = RuntimeSetting(
        "ENABLE_LIMIT_PROBE", SECTION_PROBE, SettingType.BOOL, "true",
        "Probe every account in the background so limit readings stay fresh even when no traffic routes to it.",
    )
    val LIMIT_PROBE_INTERVAL_SECONDS = RuntimeSetting(
        "LIMIT_PROBE_INTERVAL_SECONDS", SECTION_PROBE, SettingType.INT, "1800",
        "Baseline seconds between probes of a healthy account (accounts are also re-probed right after a window resets).",
        min = 60.0, max = 86_400.0,
    )
    val LIMIT_PROBE_RETRY_SECONDS = RuntimeSetting(
        "LIMIT_PROBE_RETRY_SECONDS", SECTION_PROBE, SettingType.INT, "60",
        "First retry after a failed probe; doubles on each further failure, up to the baseline interval.",
        min = 10.0, max = 86_400.0,
    )
    val LIMIT_PROBE_MODEL = RuntimeSetting(
        "LIMIT_PROBE_MODEL", SECTION_PROBE, SettingType.STRING, "claude-haiku-4-5-20251001",
        "Model the probe asks for a one-token answer. Keep it the cheapest one.",
        check = ::modelId,
    )
    val ENABLE_MODELS_REFRESH = RuntimeSetting(
        "ENABLE_MODELS_REFRESH", SECTION_MODELS, SettingType.BOOL, "true",
        "Re-read Anthropic's /v1/models in the background. Off keeps the stored list; \"Refresh from Anthropic\" still works.",
    )
    val MODELS_REFRESH_HOURS = RuntimeSetting(
        "MODELS_REFRESH_HOURS", SECTION_MODELS, SettingType.DOUBLE, "6",
        "Hours between background model listings.",
        min = 0.25, max = 720.0,
    )
    val ENABLE_PRICING_SYNC = RuntimeSetting(
        "ENABLE_PRICING_SYNC", SECTION_PRICING, SettingType.BOOL, "true",
        "Pull the base price layer from the public price list. Admin price overrides always win either way.",
    )
    val PRICING_SYNC_URL = RuntimeSetting(
        "PRICING_SYNC_URL", SECTION_PRICING, SettingType.STRING,
        "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
        "LiteLLM-format price file to sync from. The env var also accepts \"off\" (same as disabling the sync).",
        check = ::httpUrl,
    )
    val PRICING_SYNC_HOURS = RuntimeSetting(
        "PRICING_SYNC_HOURS", SECTION_PRICING, SettingType.DOUBLE, "24",
        "Hours between price syncs.",
        min = 0.25, max = 720.0,
    )
    val SELECTION_STRATEGY = RuntimeSetting(
        "SELECTION_STRATEGY", SECTION_ROUTING, SettingType.STRING, "PRIORITY",
        "Order inside a tier: PRIORITY drains accounts by priority; DEADLINE spends the weekly window that resets first.",
        choices = listOf("PRIORITY", "DEADLINE"),
    )
    val CLAUDE_CODE_USER_AGENT = RuntimeSetting(
        "CLAUDE_CODE_USER_AGENT", SECTION_ROUTING, SettingType.STRING, "claude-cli/2.1.292 (external, cli)",
        "User agent the service presents on requests it makes itself (chat, limit probe, model listing). " +
            "Anthropic gates new models on the CLI version in it.",
        check = { v -> if (v.startsWith("claude-cli/")) null else "must start with claude-cli/" },
    )
    val SESSION_MAP_TTL_DAYS = RuntimeSetting(
        "SESSION_MAP_TTL_DAYS", SECTION_HOUSEKEEPING, SettingType.INT, "30",
        "Days of session-id rotation state to keep; older rows are pruned daily.",
        min = 1.0, max = 3650.0,
    )

    val all: List<RuntimeSetting> = listOf(
        ENABLE_LIMIT_PROBE, LIMIT_PROBE_INTERVAL_SECONDS, LIMIT_PROBE_RETRY_SECONDS, LIMIT_PROBE_MODEL,
        ENABLE_MODELS_REFRESH, MODELS_REFRESH_HOURS,
        ENABLE_PRICING_SYNC, PRICING_SYNC_URL, PRICING_SYNC_HOURS,
        SELECTION_STRATEGY, CLAUDE_CODE_USER_AGENT,
        SESSION_MAP_TTL_DAYS,
    )
    private val byKey = all.associateBy { it.key }

    fun find(key: String): RuntimeSetting? = byKey[key]

    /** Bumped on every write, so a sleeping loop can wake up and re-read. */
    private val version = MutableStateFlow(0L)

    // ---- reads ----

    /** The admin override; null when there is none, or when no database is up (unit tests). */
    fun override(s: RuntimeSetting): String? = runCatching { SettingsRepo.get(PREFIX + s.key) }.getOrNull()

    fun env(s: RuntimeSetting): String? = envOrProp(s.key)

    fun resolve(s: RuntimeSetting): Pair<String, SettingSource> {
        override(s)?.let { o -> lenient(s, o)?.let { return it to SettingSource.OVERRIDE } }
        env(s)?.let { e -> lenient(s, e)?.let { return it to SettingSource.ENV } }
        return s.default to SettingSource.DEFAULT
    }

    fun raw(s: RuntimeSetting): String = resolve(s).first

    fun bool(s: RuntimeSetting): Boolean = parseBool(raw(s)) ?: parseBool(s.default)!!
    fun long(s: RuntimeSetting): Long = raw(s).toDoubleOrNull()?.toLong() ?: s.default.toLong()
    fun double(s: RuntimeSetting): Double = raw(s).toDoubleOrNull() ?: s.default.toDouble()
    fun string(s: RuntimeSetting): String = raw(s)

    /** An interval setting expressed in hours. */
    fun hours(s: RuntimeSetting): Duration = Duration.ofMillis((double(s) * 3_600_000).toLong())

    fun describe(s: RuntimeSetting): RuntimeSettingDto {
        val (value, source) = resolve(s)
        return RuntimeSettingDto(
            key = s.key, section = s.section, type = s.type.name.lowercase(), description = s.description,
            default = s.default, envValue = env(s), override = override(s), effective = value,
            source = source.name.lowercase(), min = s.min, max = s.max, choices = s.choices,
        )
    }

    fun list(): List<RuntimeSettingDto> = all.map(::describe)

    // ---- writes ----

    /** Stores an override. Throws [IllegalArgumentException] with a user-facing reason. */
    fun set(s: RuntimeSetting, value: String) {
        val normalized = validate(s, value)
        SettingsRepo.set(PREFIX + s.key, normalized)
        log.info("runtime setting {} overridden: {}", s.key, normalized)
        changed(s)
    }

    /** Drops the override; the env value (or the default) applies again. */
    fun reset(s: RuntimeSetting) {
        SettingsRepo.delete(PREFIX + s.key)
        log.info("runtime setting {} reset to env/default", s.key)
        changed(s)
    }

    private fun changed(s: RuntimeSetting) {
        // The pool reads the strategy inside its mutex on every request, so it is memoised there.
        if (s == SELECTION_STRATEGY) org.claudeproxy.accounts.SelectionStrategy.invalidate()
        version.update { it + 1 }
    }

    /** The canonical stored form of [value], or an [IllegalArgumentException] saying why not. */
    fun validate(s: RuntimeSetting, value: String): String {
        val v = value.trim()
        require(v.isNotEmpty()) { "${s.key}: value required" }
        return when (s.type) {
            SettingType.BOOL -> parseBool(v)?.toString() ?: throw IllegalArgumentException("${s.key}: expected true or false")
            SettingType.INT -> {
                val n = v.toLongOrNull() ?: throw IllegalArgumentException("${s.key}: expected a whole number")
                inRange(s, n.toDouble())
                n.toString()
            }
            SettingType.DOUBLE -> {
                val n = v.toDoubleOrNull()?.takeIf { it.isFinite() } ?: throw IllegalArgumentException("${s.key}: expected a number")
                inRange(s, n)
                n.toString()
            }
            SettingType.STRING -> {
                require(v.length <= MAX_STRING) { "${s.key}: at most $MAX_STRING characters" }
                val choice = s.choices?.let { cs ->
                    cs.firstOrNull { it.equals(v, ignoreCase = true) }
                        ?: throw IllegalArgumentException("${s.key}: one of ${cs.joinToString(", ")}")
                }
                s.check?.invoke(v)?.let { throw IllegalArgumentException("${s.key}: $it") }
                choice ?: v
            }
        }
    }

    private fun inRange(s: RuntimeSetting, n: Double) {
        s.min?.let { require(n >= it) { "${s.key}: at least ${fmt(it)}" } }
        s.max?.let { require(n <= it) { "${s.key}: at most ${fmt(it)}" } }
    }

    /**
     * An env (or stored) value as the loops would read it: garbage falls through to the next
     * layer, an out-of-range number is clamped. Strings pass as-is — the env var of
     * PRICING_SYNC_URL legitimately says "off", which the strict [validate] would refuse.
     */
    private fun lenient(s: RuntimeSetting, raw: String): String? {
        val v = raw.trim().ifEmpty { return null }
        return when (s.type) {
            SettingType.BOOL -> parseBool(v)?.toString()
            SettingType.INT -> v.toLongOrNull()?.let { clamp(s, it.toDouble()).toLong().toString() }
            SettingType.DOUBLE -> v.toDoubleOrNull()?.takeIf { it.isFinite() }?.let { clamp(s, it).toString() }
            SettingType.STRING -> s.choices?.let { cs -> cs.firstOrNull { it.equals(v, ignoreCase = true) } } ?: v.takeIf { s.choices == null }
        }
    }

    private fun clamp(s: RuntimeSetting, n: Double): Double =
        n.coerceAtLeast(s.min ?: Double.NEGATIVE_INFINITY).coerceAtMost(s.max ?: Double.POSITIVE_INFINITY)

    private fun fmt(n: Double) = if (n == Math.floor(n)) n.toLong().toString() else n.toString()

    internal fun parseBool(v: String): Boolean? = when (v.trim().lowercase()) {
        "true", "1", "yes", "on" -> true
        "false", "0", "no", "off" -> false
        else -> null
    }

    // ---- loop support ----

    /** Suspends until any setting changes, or [timeout] passes (null = no timeout). */
    suspend fun awaitChange(timeout: Duration? = null) {
        val seen = version.value
        if (timeout == null) version.first { it != seen }
        else withTimeoutOrNull(timeout.toMillis().coerceAtLeast(1)) { version.first { it != seen } }
    }

    /**
     * Runs [action] every [interval] while [enabled] holds — both re-read on every pass, so an
     * admin change applies without a restart. Disabled, the loop parks until a setting changes;
     * a shortened interval wakes it early and fires once the new period since the last run is up.
     */
    suspend fun periodic(
        enabled: () -> Boolean,
        interval: () -> Duration,
        now: () -> Instant = Instant::now,
        action: suspend () -> Unit,
    ) {
        var last: Instant? = null
        while (true) {
            if (!enabled()) {
                awaitChange()
                continue
            }
            val at = now()
            val due = last?.plus(interval())
            if (due == null || !at.isBefore(due)) {
                last = at
                runCatching { action() }.onFailure {
                    if (it is kotlinx.coroutines.CancellationException) throw it
                    log.warn("periodic job failed: {}", it.message)
                }
            } else {
                awaitChange(Duration.between(at, due))
            }
        }
    }

    // ---- validators ----

    private fun modelId(v: String): String? =
        if (v.length <= 128 && v.all { it.isLetterOrDigit() || it == '-' || it == '.' || it == '_' }) null
        else "not a model id"

    private fun httpUrl(v: String): String? = runCatching {
        val u = java.net.URI(v)
        if (u.scheme?.lowercase() in setOf("http", "https") && !u.host.isNullOrBlank()) null else "must be an http(s) URL"
    }.getOrElse { "must be an http(s) URL" }
}
