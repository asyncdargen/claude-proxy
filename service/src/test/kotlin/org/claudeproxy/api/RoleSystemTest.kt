package org.claudeproxy.api

import io.ktor.client.request.*
import io.ktor.client.statement.bodyAsText
import io.ktor.http.*
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.*
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.response.respond
import io.ktor.server.routing.*
import io.ktor.server.testing.testApplication
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.claudeproxy.access.Access
import org.claudeproxy.access.LimitKind
import org.claudeproxy.accounts.AccountPool
import org.claudeproxy.accounts.AccountRepo
import org.claudeproxy.accounts.AccountSecret
import org.claudeproxy.auth.*
import org.claudeproxy.datapath.DatapathService
import org.claudeproxy.db.Roles
import org.claudeproxy.db.Settings
import org.claudeproxy.model.AccountKind
import org.claudeproxy.model.AccountType
import org.claudeproxy.model.Permission
import org.claudeproxy.repo.*
import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.deleteWhere
import org.jetbrains.exposed.sql.or
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction
import org.jetbrains.exposed.sql.update
import java.io.File
import kotlin.test.*

/** DB-backed: role CRUD, inheritance on write, migration, enforcement and route permissions. */
class RoleSystemTest {
    private val json = Json { ignoreUnknownKeys = true }
    private lateinit var file: File

    @BeforeTest fun setup() { file = freshDb() }
    @AfterTest fun teardown() { file.delete() }

    private fun roleId(name: String) = RoleRepo.list().single { it.name == name }.id

    @Test fun `cycles are rejected on write`() {
        val a = RoleRepo.create(RoleInput(name = "a"))
        val b = RoleRepo.create(RoleInput(name = "b", parents = listOf(a)))
        val c = RoleRepo.create(RoleInput(name = "c", parents = listOf(b)))
        assertFailsWith<RoleCycleException> { RoleRepo.update(a, RoleInput(parents = listOf(c))) }
        assertFailsWith<RoleCycleException> { RoleRepo.update(a, RoleInput(parents = listOf(a))) }
        assertTrue(RoleRepo.get(a)!!.parents.isEmpty())
    }

    @Test fun `role edits apply to users at once (graph cache evicted)`() {
        val base = RoleRepo.create(RoleInput(name = "base", permissions = listOf("PROXY_USE")))
        val team = RoleRepo.create(RoleInput(name = "team", rank = 5))
        val uid = UserRepo.create("u", "pw", listOf("team"), emptyList(), null)
        assertFalse(Permission.PROXY_USE in UserRepo.permissionsOf(uid))
        RoleRepo.update(team, RoleInput(parents = listOf(base), limits = RoleLimitsDto(dailyCostLimit = 4.0)))
        assertTrue(Permission.PROXY_USE in UserRepo.permissionsOf(uid))
        assertEquals(4.0, UserRepo.dailyLimitOf(uid))
        UserRepo.update(uid, null, null, null, null, 9.0, false)
        assertEquals(9.0, UserRepo.dailyLimitOf(uid), "individual override wins")
        RoleRepo.delete(base)
        assertFalse(Permission.PROXY_USE in UserRepo.permissionsOf(uid))
    }

    @Test fun `upgrade keeps existing access - ranks backfilled once, individual limits and groups still apply`() {
        val g = GroupRepo.create("team")
        val uid = UserRepo.create("legacy", "pw", listOf("user"), listOf(g), 2.5, 1.0, null)
        val before = Access.of(uid)!!
        // simulate a database from before role ranks: everything at 0, no marker
        transaction {
            Roles.update { it[rank] = 0 }
            Settings.deleteWhere { key eq "migrated:role_ranks" }
        }
        freshDbAt(file)
        val after = Access.of(uid)!!
        assertEquals(before.permissions, after.permissions)
        assertEquals(setOf(g), after.allowedGroups)
        assertEquals(2.5, after.limit(LimitKind.PROXY))
        assertEquals(1.0, after.limit(LimitKind.ROUTING))
        assertNull(after.limit(LimitKind.CHAT))
        val ranks = RoleRepo.list().associate { it.name to it.rank }
        assertEquals(100, ranks["admin"]); assertEquals(10, ranks["user"])
        // admin still has everything
        assertEquals(Permission.entries.toSet(), UserRepo.permissionsOf(1))
    }

    @Test fun `role pools widen selection, role limits are enforced`() = runBlocking {
        val g = GroupRepo.create("vip")
        AccountRepo.create(
            name = "grouped", type = AccountType.OAUTH, groupId = g, priority = 1, threshold = 0.9, kind = AccountKind.PRO,
            secret = AccountSecret(accessToken = "sk-ant-oat-X", refreshToken = "r"), createdBy = 1,
        )
        val pool = AccountPool().also { it.reload() }
        val svc = DatapathService(pool)
        RoleRepo.create(RoleInput(name = "plain", permissions = listOf("PROXY_USE", "POOL_GLOBAL_USE")))
        val uid = UserRepo.create("p", "pw", listOf("plain"), emptyList(), null)
        val token = ProxyTokenRepo.create(uid, "t").token!!
        assertTrue(svc.resolve(token, "POST", "/v1/messages").candidates.isEmpty(), "group account out of reach")

        val vip = RoleRepo.create(RoleInput(name = "vip-access", groups = listOf(g)))
        UserRepo.update(uid, null, null, listOf("plain", "vip-access"), null, null, false)
        val r = svc.resolve(token, "POST", "/v1/messages")
        assertEquals(1, r.candidates.size)
        assertFalse(r.overLimit)

        RoleRepo.update(vip, RoleInput(limits = RoleLimitsDto(dailyCostLimit = 0.0)))
        val limited = svc.resolve(token, "POST", "/v1/messages")
        assertTrue(limited.overLimit)
        assertEquals(0.0, limited.dailyLimitUsd)
        assertTrue(limited.candidates.isEmpty(), "over the limit only personal accounts remain")
    }

    // ---- built-in roles: seeded once, the system role is protected ----

    @Test fun `fresh database gets the four built-in roles and the bootstrap admin`() {
        val roles = RoleRepo.list()
        assertEquals(setOf("admin", "manager", "viewer", "user"), roles.map { it.name }.toSet())
        assertEquals(listOf("admin"), roles.filter { it.system }.map { it.name })
        assertEquals(listOf("admin"), UserRepo.get(1)!!.roles)
        assertEquals(Permission.entries.toSet(), UserRepo.permissionsOf(1))
    }

    @Test fun `a deleted built-in role stays deleted across restarts`() {
        RoleRepo.delete(roleId("viewer"))
        RoleRepo.delete(roleId("user"))
        freshDbAt(file)
        freshDbAt(file)
        assertEquals(setOf("admin", "manager"), RoleRepo.list().map { it.name }.toSet())
    }

    @Test fun `upgrade from before the seed marker creates nothing and flags the admin role`() {
        RoleRepo.delete(roleId("viewer"))
        transaction {
            Roles.update { it[system] = false }
            Settings.deleteWhere { (key eq "seeded:builtin_roles") or (key eq "migrated:system_role") }
        }
        freshDbAt(file)
        val roles = RoleRepo.list()
        assertEquals(setOf("admin", "manager", "user"), roles.map { it.name }.toSet())
        assertEquals(listOf("admin"), roles.filter { it.system }.map { it.name })
        // the backfill ran once; the next start leaves everything as it is
        freshDbAt(file)
        assertEquals(listOf("admin"), RoleRepo.list().filter { it.system }.map { it.name })
        assertEquals(setOf("admin", "manager", "user"), RoleRepo.list().map { it.name }.toSet())
    }

    @Test fun `the system role cannot be deleted, renamed or lose ADMIN`() = testApplication {
        application { mount() }
        val adminC = client.get("/test-login/1").headers[HttpHeaders.SetCookie]!!.substringBefore(';')
        suspend fun send(m: HttpMethod, path: String, body: String? = null) = client.request(path) {
            method = m; header(HttpHeaders.Cookie, adminC)
            if (body != null) { contentType(ContentType.Application.Json); setBody(body) }
        }
        val admin = roleId("admin")
        val del = send(HttpMethod.Delete, "/api/roles/$admin")
        assertEquals(HttpStatusCode.BadRequest, del.status)
        assertTrue("can't be deleted" in del.bodyAsText(), del.bodyAsText())
        assertEquals(HttpStatusCode.BadRequest, send(HttpMethod.Patch, "/api/roles/$admin", """{"name":"root"}""").status)
        val dropAdmin = send(HttpMethod.Patch, "/api/roles/$admin", """{"permissions":["PROXY_USE"]}""")
        assertEquals(HttpStatusCode.BadRequest, dropAdmin.status)
        assertTrue("ADMIN" in dropAdmin.bodyAsText())
        // unchanged name + ADMIN kept is an ordinary edit
        assertEquals(HttpStatusCode.OK, send(HttpMethod.Patch, "/api/roles/$admin",
            """{"name":"admin","permissions":["ADMIN"],"limits":{"dailyTotalCostLimit":7}}""").status)
        val after = RoleRepo.get(admin)!!
        assertEquals("admin", after.name); assertEquals(listOf("ADMIN"), after.permissions)
        assertEquals(7.0, after.limits.dailyTotalCostLimit)
        // other built-in roles are ordinary
        assertEquals(HttpStatusCode.OK, send(HttpMethod.Delete, "/api/roles/${roleId("viewer")}").status)
        assertEquals(Permission.entries.toSet(), UserRepo.permissionsOf(1))
    }

    // ---- total daily limit ----

    @Test fun `total limit blocks when proxy + routing + chat reach it while each source is under its own`() = runBlocking {
        val shared = AccountRepo.create(
            name = "shared", type = AccountType.OAUTH, groupId = null, priority = 1, threshold = 0.9, kind = AccountKind.PRO,
            secret = AccountSecret(accessToken = "sk-ant-oat-X", refreshToken = "r"), createdBy = 1,
        )
        RoleRepo.create(RoleInput(name = "metered", rank = 5, permissions = listOf("PROXY_USE", "ROUTING_USE", "CHAT_USE", "POOL_GLOBAL_USE")))
        val uid = UserRepo.create("m", "pw", listOf("metered"), emptyList(), null)
        val personal = AccountRepo.create(
            name = "own", type = AccountType.OAUTH, groupId = null, priority = 1, threshold = 0.9, kind = AccountKind.PRO,
            secret = AccountSecret(accessToken = "sk-ant-oat-Y", refreshToken = "r"), createdBy = uid, ownerId = uid,
        )
        val pool = AccountPool().also { it.reload() }
        val svc = DatapathService(pool)
        val proxyTok = ProxyTokenRepo.create(uid, "p").token!!
        val routingTok = RoutingTokenRepo.create(uid, "r").token!!
        val billed = BilledUsage(input = 1_000_000)
        val model = "claude-sonnet-4-6"
        val cost = ModelPriceRepo.costOf(model, billed)
        assertTrue(cost > 0)
        // per-source limits far away; the total sits between 2 and 3 requests' worth
        RoleRepo.update(roleId("metered"), RoleInput(limits = RoleLimitsDto(
            dailyCostLimit = cost * 10, dailyRoutingCostLimit = cost * 10, dailyChatCostLimit = cost * 10,
            dailyTotalCostLimit = cost * 2.5,
        )))
        assertEquals(cost * 2.5, Access.of(uid)!!.limit(LimitKind.TOTAL))

        // personal-account spend is the user's own quota: never counted
        repeat(5) { s -> UsageRepo.record(personal, uid, billed, 200, model, listOf("proxy", "routing", "chat")[s % 3]) }
        assertEquals(0.0, UsageRepo.dailyPoolSpendTotal(uid))
        UsageRepo.record(shared, uid, billed, 200, model, "proxy")
        UsageRepo.record(shared, uid, billed, 200, model, "routing")
        assertFalse(svc.resolve(proxyTok, "POST", "/v1/messages").overLimit)
        assertFalse(svc.resolve(routingTok, "POST", "/v1/messages", source = "routing").overLimit)

        UsageRepo.record(shared, uid, billed, 200, model, "chat")
        assertEquals(cost * 3, UsageRepo.dailyPoolSpendTotal(uid), 1e-9)
        // the cached total agrees with a cold read of the database
        org.claudeproxy.cache.MemoryCache.clear()
        assertEquals(cost * 3, UsageRepo.dailyPoolSpendTotal(uid), 1e-9)
        val p = svc.resolve(proxyTok, "POST", "/v1/messages")
        assertTrue(p.overLimit)
        assertEquals(cost * 2.5, p.dailyLimitUsd)
        assertEquals(listOf(personal), p.candidates.map { it.accountId }, "over the total only personal accounts remain")
        assertTrue(svc.resolve(routingTok, "POST", "/v1/messages", source = "routing").overLimit)
        assertTrue(org.claudeproxy.datapath.DailyLimits.check(Access.of(uid)!!, uid, "chat").over)
        // each per-source limit on its own would still have let all three through
        listOf("proxy", "routing", "chat").forEach { assertTrue(UsageRepo.dailyPoolSpend(uid, it) < cost * 10) }

        // a user override wins over the role's total, in both directions
        UserRepo.update(uid, null, null, null, null, null, false, dailyTotalCostLimit = cost * 100)
        assertFalse(svc.resolve(proxyTok, "POST", "/v1/messages").overLimit)
        UserRepo.update(uid, null, null, null, null, null, false, clearTotalLimit = true)
        assertTrue(svc.resolve(proxyTok, "POST", "/v1/messages").overLimit)
        // the per-source limit still applies on its own when the total has room
        RoleRepo.update(roleId("metered"), RoleInput(limits = RoleLimitsDto(dailyCostLimit = cost / 2)))
        val own = svc.resolve(proxyTok, "POST", "/v1/messages")
        assertTrue(own.overLimit); assertEquals(cost / 2, own.dailyLimitUsd)
        assertFalse(svc.resolve(routingTok, "POST", "/v1/messages", source = "routing").overLimit)
    }

    @Test fun `total limit round-trips through user and role routes and the access explanation`() = testApplication {
        application { mount() }
        val adminC = client.get("/test-login/1").headers[HttpHeaders.SetCookie]!!.substringBefore(';')
        suspend fun send(m: HttpMethod, path: String, body: String? = null) = client.request(path) {
            method = m; header(HttpHeaders.Cookie, adminC)
            if (body != null) { contentType(ContentType.Application.Json); setBody(body) }
        }
        val created = send(HttpMethod.Post, "/api/roles", """{"name":"capped","rank":4,"limits":{"dailyTotalCostLimit":12.5}}""")
        assertEquals(12.5, json.decodeFromString<RolesPayload>(created.bodyAsText()).roles.single { it.name == "capped" }.limits.dailyTotalCostLimit)
        val user = json.decodeFromString<org.claudeproxy.model.UserDto>(
            send(HttpMethod.Post, "/api/users", """{"username":"t","password":"pw","roles":["capped"]}""").bodyAsText())
        assertEquals(12.5, user.dailyTotalCostLimit)
        assertNull(user.individualLimits.dailyTotalCostLimit)
        var access = json.decodeFromString<EffectiveAccessDto>(send(HttpMethod.Get, "/api/users/${user.id}/access").bodyAsText())
        val total = access.limits.single { it.kind == "total" }
        assertEquals(12.5, total.value); assertEquals("role", total.source); assertEquals("capped", total.role)

        val patched = json.decodeFromString<org.claudeproxy.model.UserDto>(
            send(HttpMethod.Patch, "/api/users/${user.id}", """{"dailyTotalCostLimit":3}""").bodyAsText())
        assertEquals(3.0, patched.dailyTotalCostLimit); assertEquals(3.0, patched.individualLimits.dailyTotalCostLimit)
        access = json.decodeFromString(send(HttpMethod.Get, "/api/users/${user.id}/access").bodyAsText())
        assertEquals("user", access.limits.single { it.kind == "total" }.source)
        val cleared = json.decodeFromString<org.claudeproxy.model.UserDto>(
            send(HttpMethod.Patch, "/api/users/${user.id}", """{"clearTotalLimit":true}""").bodyAsText())
        assertEquals(12.5, cleared.dailyTotalCostLimit); assertNull(cleared.individualLimits.dailyTotalCostLimit)
    }

    @Test fun `upgrade adds the total-limit and system columns without changing access`() {
        val g = GroupRepo.create("team")
        val uid = UserRepo.create("legacy", "pw", listOf("user"), listOf(g), 2.5, 1.0, 0.5)
        val before = Access.of(uid)!!
        // a database from before this release: no new columns, no markers
        transaction {
            exec("ALTER TABLE users DROP COLUMN daily_total_cost_limit")
            exec("ALTER TABLE roles DROP COLUMN daily_total_cost_limit")
            exec("ALTER TABLE roles DROP COLUMN system_role")
            Settings.deleteWhere { (key eq "seeded:builtin_roles") or (key eq "migrated:system_role") }
        }
        freshDbAt(file)
        val after = Access.of(uid)!!
        assertEquals(before.permissions, after.permissions)
        assertEquals(before.allowedGroups, after.allowedGroups)
        assertEquals(before.limits, after.limits)
        assertNull(after.limit(LimitKind.TOTAL))
        assertEquals(setOf("admin", "manager", "viewer", "user"), RoleRepo.list().map { it.name }.toSet())
        assertTrue(RoleRepo.get(roleId("admin"))!!.system)
        assertEquals(Permission.entries.toSet(), UserRepo.permissionsOf(1))
    }

    // ---- routes ----

    private fun Application.mount() {
        installSecurity(TEST_SECRET)
        install(ContentNegotiation) { json(Json { encodeDefaults = true }) }
        install(StatusPages) {
            exception<ForbiddenException> { call, _ -> call.respond(HttpStatusCode.Forbidden) }
            exception<UnauthorizedException> { call, _ -> call.respond(HttpStatusCode.Unauthorized) }
        }
        routing {
            get("/test-login/{id}") {
                call.setUserSession(UserRepo.findAuth(call.parameters["id"]!!.toInt())!!)
                call.respond("ok")
            }
            route("/api") { accessRoutes(AccountPool()) }
        }
    }

    @Test fun `route permissions - USERS_MANAGE manages roles but cannot hand out ADMIN`() = testApplication {
        RoleRepo.create("hr", listOf("USERS_MANAGE"))
        RoleRepo.create("nobody", listOf("PROXY_USE"))
        val hr = UserRepo.create("hr", "pw", listOf("hr"), emptyList(), null)
        val plain = UserRepo.create("plain", "pw", listOf("nobody"), emptyList(), null)
        application { mount() }
        suspend fun login(id: Int) = client.get("/test-login/$id").headers[HttpHeaders.SetCookie]!!.substringBefore(';')
        val hrC = login(hr); val plainC = login(plain); val adminC = login(1)
        suspend fun send(m: HttpMethod, path: String, cookie: String, body: String? = null) = client.request(path) {
            method = m; header(HttpHeaders.Cookie, cookie)
            if (body != null) { contentType(ContentType.Application.Json); setBody(body) }
        }

        assertEquals(HttpStatusCode.Forbidden, send(HttpMethod.Get, "/api/roles", plainC).status)
        assertEquals(HttpStatusCode.OK, send(HttpMethod.Get, "/api/permissions", plainC).status)

        val created = send(HttpMethod.Post, "/api/roles", hrC, """{"name":"dev","permissions":["PROXY_USE"],"rank":3,"limits":{"dailyCostLimit":2}}""")
        assertEquals(HttpStatusCode.OK, created.status)
        val payload = json.decodeFromString<RolesPayload>(created.bodyAsText())
        val dev = payload.roles.single { it.name == "dev" }
        assertEquals(3, dev.rank); assertEquals(2.0, dev.limits.dailyCostLimit)
        assertEquals(Permission.entries.size, payload.catalog.size)

        assertEquals(HttpStatusCode.Forbidden, send(HttpMethod.Post, "/api/roles", hrC, """{"name":"sneaky","permissions":["ADMIN"]}""").status)
        assertEquals(HttpStatusCode.Forbidden, send(HttpMethod.Patch, "/api/roles/${dev.id}", hrC, """{"parents":[${roleId("admin")}]}""").status)
        assertEquals(HttpStatusCode.Forbidden, send(HttpMethod.Patch, "/api/roles/${roleId("admin")}", hrC, """{"description":"x"}""").status)
        assertEquals(HttpStatusCode.Forbidden, send(HttpMethod.Patch, "/api/users/$plain", hrC, """{"roles":["admin"]}""").status)
        assertEquals(HttpStatusCode.Forbidden, send(HttpMethod.Patch, "/api/users/$plain", hrC, """{"extraPermissions":["ADMIN"]}""").status)
        assertEquals(HttpStatusCode.Forbidden, send(HttpMethod.Patch, "/api/users/1", hrC, """{"password":"x"}""").status)

        // cycle → 400
        val child = send(HttpMethod.Post, "/api/roles", hrC, """{"name":"child","parents":[${dev.id}]}""")
        val childId = json.decodeFromString<RolesPayload>(child.bodyAsText()).roles.single { it.name == "child" }.id
        assertEquals(HttpStatusCode.BadRequest, send(HttpMethod.Patch, "/api/roles/${dev.id}", hrC, """{"parents":[$childId]}""").status)

        // user update with roles + extras; effective access explains the sources
        assertEquals(HttpStatusCode.OK, send(HttpMethod.Patch, "/api/users/$plain", hrC, """{"roles":["child"],"extraPermissions":["CHAT_USE"]}""").status)
        val access = json.decodeFromString<EffectiveAccessDto>(send(HttpMethod.Get, "/api/users/$plain/access", hrC).bodyAsText())
        assertEquals(listOf("dev via child"), access.permissions.single { it.permission == "PROXY_USE" }.sources)
        assertEquals(listOf("individual"), access.permissions.single { it.permission == "CHAT_USE" }.sources)
        val proxy = access.limits.single { it.kind == "proxy" }
        assertEquals(2.0, proxy.value); assertEquals("dev", proxy.role); assertEquals("child", proxy.via)

        // the admin may do what HR may not
        assertEquals(HttpStatusCode.OK, send(HttpMethod.Patch, "/api/users/$plain", adminC, """{"roles":["admin"]}""").status)
        assertTrue(Permission.ADMIN in UserRepo.permissionsOf(plain))
    }
}
