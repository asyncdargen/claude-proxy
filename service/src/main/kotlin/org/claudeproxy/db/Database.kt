package org.claudeproxy.db

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.claudeproxy.Config
import org.claudeproxy.model.Permission
import org.jetbrains.exposed.sql.Database
import org.jetbrains.exposed.sql.SchemaUtils
import org.jetbrains.exposed.sql.and
import org.jetbrains.exposed.sql.insert
import org.jetbrains.exposed.sql.insertIgnore
import org.jetbrains.exposed.sql.select
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction
import org.jetbrains.exposed.sql.update
import org.slf4j.LoggerFactory
import java.io.File
import java.time.Instant

private val log = LoggerFactory.getLogger("Database")

object Db {
    lateinit var database: Database
        private set

    fun init(config: Config) {
        val hikari = if (config.databaseUrl.isNotBlank()) {
            // PostgreSQL — proper concurrent writes, no lock contention.
            HikariConfig().apply {
                jdbcUrl = config.databaseUrl
                driverClassName = "org.postgresql.Driver"
                username = config.databaseUser
                password = config.databasePassword
                maximumPoolSize = 10
            }
        } else {
            // SQLite fallback. Pragmas in the URL apply to every pooled connection so
            // writers wait for the lock (busy_timeout) instead of failing with SQLITE_BUSY.
            File(config.dbPath).absoluteFile.parentFile?.mkdirs()
            HikariConfig().apply {
                jdbcUrl = "jdbc:sqlite:${config.dbPath}?journal_mode=WAL&synchronous=NORMAL&busy_timeout=15000&foreign_keys=on"
                driverClassName = "org.sqlite.JDBC"
                maximumPoolSize = 4
                connectionInitSql = "PRAGMA busy_timeout=15000;"
            }
        }
        val ds = HikariDataSource(hikari)
        database = Database.connect(ds)
        org.claudeproxy.repo.SettingsRepo.invalidate()

        transaction(database) {
            SchemaUtils.createMissingTablesAndColumns(*ALL_TABLES)
            UsageRollupState.install(this)
            seedRoles()
            migrateSystemRole()
            migrateGlobalPoolPermission()
            migrateChatPermission()
            migrateWindowAttributionPermission()
            migrateAccountKind()
            migrateRoleRanks()
            seedAdmin(config)
        }
        // the role graph is cached process-wide; a (re)initialised database must not see another's
        org.claudeproxy.repo.RoleRepo.invalidate()
        org.claudeproxy.repo.ModelPriceRepo.seedDefaults()
        log.info("Database ready ({})", if (config.databaseUrl.isNotBlank()) "PostgreSQL" else "SQLite ${config.dbPath}")
    }

    /**
     * The built-in roles, created once — on a database with no roles at all — and never again: a
     * built-in role the admin deletes stays deleted (every redeploy restarts the service, and
     * re-inserting missing ones on each start brought "viewer" back after every deploy). An
     * existing database that predates the marker gets only the marker. The admin role is flagged
     * [Roles.system] here; older databases get the flag from [migrateSystemRole].
     */
    private fun seedRoles() {
        val markerKey = "seeded:builtin_roles"
        if (marked(markerKey)) return
        if (Roles.selectAll().limit(1).none()) {
            val defaults = mapOf(
                "admin" to Permission.entries.toList(),
                "manager" to listOf(Permission.ACCOUNTS_MANAGE, Permission.ACCOUNTS_VIEW, Permission.ACCOUNTS_OWN_MANAGE, Permission.ACCOUNTS_ORDER_TOGGLE, Permission.POOL_GLOBAL_USE, Permission.ROUTING_USE, Permission.CHAT_USE, Permission.STATS_VIEW, Permission.STATS_VIEW_OWN, Permission.PROXY_USE),
                "viewer" to listOf(Permission.ACCOUNTS_VIEW, Permission.STATS_VIEW, Permission.STATS_VIEW_OWN),
                "user" to listOf(Permission.PROXY_USE, Permission.STATS_VIEW_OWN, Permission.ACCOUNTS_OWN_MANAGE, Permission.ACCOUNTS_ORDER_TOGGLE, Permission.POOL_GLOBAL_USE, Permission.ROUTING_USE, Permission.CHAT_USE),
            )
            defaults.forEach { (roleName, perms) -> insertBuiltinRole(roleName, perms) }
        }
        mark(markerKey)
    }

    private fun insertBuiltinRole(roleName: String, defaults: List<Permission>): Int {
        val roleId = Roles.insert {
            it[name] = roleName
            it[rank] = BUILTIN_ROLE_RANKS[roleName] ?: 0
            it[description] = BUILTIN_ROLE_DESCRIPTIONS[roleName].orEmpty()
            it[system] = roleName == "admin"
        }[Roles.id]
        (defaults + Permission.STATS_VIEW_WINDOW_ATTRIBUTION).distinct().forEach { p ->
            RolePermissions.insertIgnore {
                it[RolePermissions.roleId] = roleId
                it[permission] = p.name
            }
        }
        return roleId
    }

    private fun marked(key: String): Boolean = Settings.selectAll().where { Settings.key eq key }.any()

    private fun mark(key: String) {
        Settings.insert {
            it[Settings.key] = key
            it[value] = Instant.now().toString()
        }
    }

    /**
     * One-time [Roles.system] backfill for databases that predate the flag: the role named "admin"
     * becomes the protected one. Done once, so a later rename of that role keeps its protection.
     */
    private fun migrateSystemRole() {
        val markerKey = "migrated:system_role"
        if (marked(markerKey)) return
        if (Roles.selectAll().where { Roles.system eq true }.none()) {
            Roles.update({ Roles.name eq "admin" }) { it[system] = true }
        }
        mark(markerKey)
    }

    private val BUILTIN_ROLE_RANKS = mapOf("admin" to 100, "manager" to 50, "viewer" to 20, "user" to 10)
    private val BUILTIN_ROLE_DESCRIPTIONS = mapOf(
        "admin" to "Full access to everything.",
        "manager" to "Manages shared accounts and sees all statistics.",
        "viewer" to "Read-only view of accounts and statistics.",
        "user" to "Uses the proxy, routing and chat with their own statistics.",
    )

    /**
     * One-time rank + description for the built-in roles on databases that predate role ranks
     * (the column arrives as 0 everywhere). Only rows still at the defaults are touched, and the
     * marker makes it run once — a rank the admin changes later is theirs. Roles carry no limits or
     * pools yet, so effective access is unchanged: the per-user limit columns and group grants
     * keep applying as the users' individual overrides.
     */
    private fun migrateRoleRanks() {
        val markerKey = "migrated:role_ranks"
        if (Settings.selectAll().where { Settings.key eq markerKey }.any()) return
        Roles.selectAll().forEach { row ->
            val name = row[Roles.name]
            val rk = BUILTIN_ROLE_RANKS[name] ?: return@forEach
            if (row[Roles.rank] != 0 && row[Roles.description].isNotEmpty()) return@forEach
            Roles.update({ Roles.id eq row[Roles.id] }) {
                if (row[Roles.rank] == 0) it[rank] = rk
                if (row[Roles.description].isEmpty()) it[description] = BUILTIN_ROLE_DESCRIPTIONS[name].orEmpty()
            }
        }
        Settings.insert {
            it[key] = markerKey
            it[value] = Instant.now().toString()
        }
    }

    /** One-time opt-out grant of named-user window estimates to every existing role. */
    private fun migrateWindowAttributionPermission() {
        // Every existing role, including custom roles, gets the permission once. Revocations persist.
        val markerKey = "migrated:window_attribution"
        if (Settings.selectAll().where { Settings.key eq markerKey }.any()) return
        Roles.selectAll().map { it[Roles.id] }.forEach { rid ->
            RolePermissions.insertIgnore {
                it[roleId] = rid
                it[permission] = Permission.STATS_VIEW_WINDOW_ATTRIBUTION.name
            }
        }
        Settings.insert {
            it[key] = markerKey
            it[value] = Instant.now().toString()
        }
    }

    /** Preserve shared pool access once for roles already holding PROXY_USE. */
    private fun migrateGlobalPoolPermission() {
        val markerKey = "migrated:pool_global_use"
        val done = Settings.selectAll().where { Settings.key eq markerKey }.any()
        if (done) return
        val roleIds = RolePermissions
            .select(RolePermissions.roleId)
            .where { RolePermissions.permission eq Permission.PROXY_USE.name }
            .map { it[RolePermissions.roleId] }
        roleIds.forEach { rid ->
            RolePermissions.insertIgnore {
                it[roleId] = rid
                it[permission] = Permission.POOL_GLOBAL_USE.name
            }
        }
        Settings.insert {
            it[key] = markerKey
            it[value] = Instant.now().toString()
        }
    }

    /**
     * One-time backfill for CHAT_USE, mirroring [migrateGlobalPoolPermission]: a role that could
     * already spend on the pool (PROXY_USE) gets the chat UI too, so the feature is reachable
     * right after an upgrade without hand-editing every role. Marked in the settings table so it
     * runs exactly once — otherwise every restart would resurrect a permission an admin removed.
     */
    private fun migrateChatPermission() {
        val markerKey = "migrated:chat_use"
        if (Settings.selectAll().where { Settings.key eq markerKey }.any()) return
        RolePermissions
            .select(RolePermissions.roleId)
            .where { RolePermissions.permission eq Permission.PROXY_USE.name }
            .map { it[RolePermissions.roleId] }
            .forEach { rid ->
                RolePermissions.insertIgnore {
                    it[roleId] = rid
                    it[permission] = Permission.CHAT_USE.name
                }
            }
        Settings.insert {
            it[key] = markerKey
            it[value] = Instant.now().toString()
        }
    }

    /**
     * One-time translation of the legacy capacity coefficient into the account's plan: ×20 was the
     * Max 20x plan (now Ultra), ×5 Max, anything else Pro. API keys are not subscriptions and stay
     * NONE. Runs once (settings marker), so a plan an admin later corrects is never overwritten.
     */
    private fun migrateAccountKind() {
        val markerKey = "migrated:account_kind"
        if (Settings.selectAll().where { Settings.key eq markerKey }.any()) return
        Accounts.selectAll().forEach { row ->
            if (row[Accounts.type] == org.claudeproxy.model.AccountType.API_KEY.name) return@forEach
            val kind = org.claudeproxy.model.AccountKind.fromLegacyCoefficient(row[Accounts.coefficient])
            Accounts.update({ Accounts.id eq row[Accounts.id] }) { it[Accounts.kind] = kind.name }
        }
        Settings.insert {
            it[key] = markerKey
            it[value] = Instant.now().toString()
        }
    }

    /** Create the bootstrap admin user from config if no users exist yet. */
    private fun seedAdmin(config: Config) {
        val hasUsers = Users.selectAll().limit(1).any()
        if (hasUsers) return
        val uid = Users.insert {
            it[username] = config.adminUser
            it[passwordHash] = org.claudeproxy.auth.Passwords.hash(config.adminPassword)
            it[enabled] = true
            it[createdAt] = Instant.now()
        }[Users.id]
        // The system role, normally; a database that has roles but no users and no admin role (all
        // deleted by hand) gets one back, since the bootstrap user must be able to administer.
        val adminRoleId = Roles.select(Roles.id).where { Roles.system eq true }.firstOrNull()?.get(Roles.id)
            ?: Roles.select(Roles.id).where { Roles.name eq "admin" }.firstOrNull()?.get(Roles.id)
            ?: insertBuiltinRole("admin", Permission.entries.toList())
        UserRoles.insert {
            it[userId] = uid
            it[roleId] = adminRoleId
        }
        log.warn("Bootstrapped admin user '{}' (change the password!)", config.adminUser)
    }
}
