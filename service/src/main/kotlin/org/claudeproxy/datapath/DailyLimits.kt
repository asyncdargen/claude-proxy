package org.claudeproxy.datapath

import org.claudeproxy.access.EffectiveAccess
import org.claudeproxy.access.LimitKind
import org.claudeproxy.repo.UsageRepo

/**
 * Where a user stands against the daily USD limits that govern one datapath. [limit]/[used] are
 * the limit that blocked the request when [over], else the datapath's own one (the figure the
 * callers have always reported). [kind] says which: the source's own or [LimitKind.TOTAL].
 */
data class DailyLimitCheck(val over: Boolean, val kind: LimitKind, val limit: Double?, val used: Double) {
    val isTotal: Boolean get() = kind == LimitKind.TOTAL
}

/**
 * The one daily-limit decision every datapath makes (Go gateway resolve, the Kotlin rollback
 * datapath, chat, `/gateway/v1/usage`): the source's own limit and the total over all sources
 * must *both* still have room. Spend is shared-pool spend on the UTC day — personal accounts are
 * the user's own quota and never count, exactly as for the per-source limits.
 */
object DailyLimits {
    fun check(access: EffectiveAccess, userId: Int, source: String): DailyLimitCheck {
        val kind = LimitKind.forSource(source)
        val own = access.limit(kind)
        val ownUsed = if (own != null) UsageRepo.dailyPoolSpend(userId, kind.key) else 0.0
        if (own != null && ownUsed >= own) return DailyLimitCheck(true, kind, own, ownUsed)
        val total = access.limit(LimitKind.TOTAL)
        if (total != null) {
            val totalUsed = UsageRepo.dailyPoolSpendTotal(userId)
            if (totalUsed >= total) return DailyLimitCheck(true, LimitKind.TOTAL, total, totalUsed)
        }
        return DailyLimitCheck(false, kind, own, ownUsed)
    }
}
