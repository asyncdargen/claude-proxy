package org.claudeproxy.api

import io.ktor.server.application.ApplicationCall
import org.claudeproxy.repo.ProxyTokenRepo
import org.claudeproxy.repo.RoutingTokenRepo
import org.claudeproxy.repo.Totals
import org.claudeproxy.repo.UsageRepo
import java.time.Instant

/*
 * Sub-day "live" grids for the per-user charts: the last hour in 5-minute buckets, the last six
 * hours in 30-minute ones, the last day hourly. Selected with `range=` on the series endpoints;
 * without it they answer the usual day buckets.
 */

/** The longest live range. Past a day the day-bucketed series already answer the question. */
internal const val LIVE_MAX_MINUTES = 24 * 60

/** Hard cap on buckets, whatever `bucket` asks for: 24h at 5-minute resolution. */
internal const val LIVE_MAX_BUCKETS = 288

/**
 * A fixed-width grid ending with the bucket that holds `now` (still filling up — that is what makes
 * the chart live). Buckets are aligned on the epoch, so a refresh five seconds later lands on the
 * same boundaries, and an hourly grid lines up with the hourly usage rollup.
 */
internal data class LiveBucketPlan(val start: Instant, val widthSeconds: Long, val buckets: Int) {
    val end: Instant get() = start.plusSeconds(widthSeconds * buckets)
    fun labels(): List<String> = (0 until buckets).map { start.plusSeconds(widthSeconds * it).toString() }
}

/**
 * `range` as minutes: "1h", "6h", "24h", "1d", "90m". Null when absent (day buckets); throws
 * [IllegalArgumentException] on anything unparseable. Ranges past a day are capped to one.
 */
internal fun parseLiveRange(raw: String?): Int? {
    val v = raw?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
    val m = Regex("""^(\d{1,5})([mhd])$""").matchEntire(v) ?: throw IllegalArgumentException("bad range: $raw")
    val n = m.groupValues[1].toInt()
    val minutes = when (m.groupValues[2]) { "m" -> n; "h" -> n * 60; else -> n * 24 * 60 }
    if (minutes <= 0) throw IllegalArgumentException("bad range: $raw")
    return minutes.coerceAtMost(LIVE_MAX_MINUTES)
}

/** Default bucket width for a live range: 5 min up to an hour, 30 min up to six, hourly beyond. */
internal fun defaultLiveBucketMinutes(rangeMinutes: Int): Int = when {
    rangeMinutes <= 60 -> 5
    rangeMinutes <= 360 -> 30
    else -> 60
}

internal fun planLiveBuckets(rangeMinutes: Int, bucketMinutes: Int? = null, now: Instant = Instant.now()): LiveBucketPlan {
    val range = rangeMinutes.coerceIn(1, LIVE_MAX_MINUTES)
    var width = (bucketMinutes ?: defaultLiveBucketMinutes(range)).coerceIn(1, range)
    var n = (range + width - 1) / width
    if (n > LIVE_MAX_BUCKETS) {
        width = (range + LIVE_MAX_BUCKETS - 1) / LIVE_MAX_BUCKETS
        n = (range + width - 1) / width
    }
    val w = width * 60L
    val end = (Math.floorDiv(now.epochSecond, w) + 1) * w
    return LiveBucketPlan(Instant.ofEpochSecond(end - n * w), w, n)
}

/** The live plan requested by `range` (+ optional `bucket` minutes), or null for day buckets. */
internal fun ApplicationCall.livePlan(now: Instant = Instant.now()): LiveBucketPlan? {
    val range = parseLiveRange(parameters["range"]) ?: return null
    return planLiveBuckets(range, parameters["bucket"]?.toIntOrNull(), now)
}

/** Per-inbound-token series on a live grid; all-time totals as on the day payload. */
internal fun buildTokenUsageLive(userId: Int, source: String, plan: LiveBucketPlan): TokenUsagePayload {
    val n = plan.buckets
    val perToken = HashMap<Int?, Triple<DoubleArray, LongArray, LongArray>>()
    UsageRepo.tokenLiveBucketsForUser(userId, source, plan.start, plan.widthSeconds, n).forEach { b ->
        val (c, t, r) = perToken.getOrPut(b.key as Int?) { Triple(DoubleArray(n), LongArray(n), LongArray(n)) }
        c[b.index] += b.cost; t[b.index] += b.tokens; r[b.index] += b.requests
    }
    val totals = UsageRepo.totalsPerTokenForUser(userId, source)
    val names = if (source == "routing") RoutingTokenRepo.namesForUser(userId) else ProxyTokenRepo.namesForUser(userId)
    val series = (perToken.keys + totals.keys).map { id ->
        val (c, t, r) = perToken[id] ?: Triple(DoubleArray(n), LongArray(n), LongArray(n))
        val tot = totals[id] ?: Totals()
        TokenUsageSeriesDto(
            tokenId = id, name = id?.let { names[it] },
            cost = c.toList(), tokens = t.toList(), requests = r.toList(),
            totalCost = tot.cost, totalTokens = tot.clean, totalRequests = tot.requests,
        )
    }.sortedByDescending { it.totalCost }
    return TokenUsagePayload(plan.labels(), series, plan.widthSeconds)
}

/** One user's spend / requests / tokens (per kind, per model) on a live grid; [source] null = all. */
internal fun buildUserLive(userId: Int, source: String?, plan: LiveBucketPlan): LiveStatsPayload {
    val n = plan.buckets
    val cost = DoubleArray(n)
    val requests = LongArray(n)
    fun kinds() = Array(4) { LongArray(n) }
    val total = kinds()
    val perModel = HashMap<String, Array<LongArray>>()
    UsageRepo.liveBucketsForUser(userId, source, plan.start, plan.widthSeconds, n).forEach { b ->
        val i = b.index
        cost[i] += b.cost; requests[i] += b.requests
        for (k in listOf(total, perModel.getOrPut(b.key as String? ?: "unknown") { kinds() })) {
            k[0][i] += b.input; k[1][i] += b.output; k[2][i] += b.cacheRead; k[3][i] += b.cacheWrite
        }
    }
    val models = perModel.keys.sorted()
    return LiveStatsPayload(
        buckets = plan.labels(), bucketSeconds = plan.widthSeconds,
        cost = cost.toList(), requests = requests.toList(),
        total = TokenTotalsDto(total[0].toList(), total[1].toList(), total[2].toList(), total[3].toList()),
        perModel = models.map { m -> perModel.getValue(m).let { TokenModelSeriesDto(m, it[0].toList(), it[1].toList(), it[2].toList(), it[3].toList()) } },
        models = models,
    )
}
