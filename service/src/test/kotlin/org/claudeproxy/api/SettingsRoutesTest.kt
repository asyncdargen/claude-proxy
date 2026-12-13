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
import kotlinx.serialization.json.Json
import org.claudeproxy.auth.*
import org.claudeproxy.config.RuntimeSettingDto
import org.claudeproxy.config.RuntimeSettings
import org.claudeproxy.repo.*
import kotlin.test.*

class SettingsRoutesTest {
    private val json = Json { ignoreUnknownKeys = true }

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
            route("/api") { runtimeSettingsRoutes() }
        }
    }

    @AfterTest fun cleanup() { RuntimeSettings.all.forEach { runCatching { RuntimeSettings.reset(it) } } }

    @Test fun `only admins read and write runtime settings`() = testApplication {
        val file = freshDb()
        try {
            RoleRepo.create("stats-only", listOf("STATS_VIEW", "USERS_MANAGE"))
            val other = UserRepo.create("other", "pw", listOf("stats-only"), emptyList(), null)
            application { mount() }
            assertEquals(HttpStatusCode.Unauthorized, client.get("/api/settings/runtime").status)
            val denied = client.get("/test-login/$other").headers[HttpHeaders.SetCookie]!!.substringBefore(';')
            assertEquals(HttpStatusCode.Forbidden, client.get("/api/settings/runtime") { header(HttpHeaders.Cookie, denied) }.status)
            assertEquals(HttpStatusCode.Forbidden, client.put("/api/settings/runtime/ENABLE_MODELS_REFRESH") {
                header(HttpHeaders.Cookie, denied); contentType(ContentType.Application.Json); setBody("""{"value":false}""")
            }.status)
            assertNull(RuntimeSettings.override(RuntimeSettings.ENABLE_MODELS_REFRESH))

            val admin = client.get("/test-login/1").headers[HttpHeaders.SetCookie]!!.substringBefore(';')
            val list = client.get("/api/settings/runtime") { header(HttpHeaders.Cookie, admin) }
            assertEquals(HttpStatusCode.OK, list.status)
            val rows = json.decodeFromString<List<RuntimeSettingDto>>(list.bodyAsText())
            val models = rows.single { it.key == "ENABLE_MODELS_REFRESH" }
            assertEquals("bool", models.type)
            assertEquals("true", models.effective)
            assertEquals("default", models.source)
            assertTrue(rows.none { it.key.contains("MASTER_KEY") || it.key.contains("DATABASE") })
        } finally { file.delete() }
    }

    @Test fun `put validates, delete resets`() = testApplication {
        val file = freshDb()
        try {
            application { mount() }
            val admin = client.get("/test-login/1").headers[HttpHeaders.SetCookie]!!.substringBefore(';')
            suspend fun put(key: String, body: String) = client.put("/api/settings/runtime/$key") {
                header(HttpHeaders.Cookie, admin); contentType(ContentType.Application.Json); setBody(body)
            }
            assertEquals(HttpStatusCode.NotFound, put("MASTER_KEY", """{"value":"x"}""").status)
            assertEquals(HttpStatusCode.BadRequest, put("MODELS_REFRESH_HOURS", """{"value":"0.1"}""").status)
            assertEquals(HttpStatusCode.BadRequest, put("MODELS_REFRESH_HOURS", """{"value":null}""").status)
            assertEquals(HttpStatusCode.BadRequest, put("MODELS_REFRESH_HOURS", """{}""").status)
            assertEquals(HttpStatusCode.BadRequest, put("ENABLE_MODELS_REFRESH", """{"value":"perhaps"}""").status)

            val ok = put("MODELS_REFRESH_HOURS", """{"value":3}""")
            assertEquals(HttpStatusCode.OK, ok.status)
            val dto = json.decodeFromString<RuntimeSettingDto>(ok.bodyAsText())
            assertEquals("override", dto.source)
            assertEquals(3.0, dto.effective.toDouble())
            assertEquals(HttpStatusCode.OK, put("ENABLE_MODELS_REFRESH", """{"value":false}""").status)
            assertFalse(RuntimeSettings.bool(RuntimeSettings.ENABLE_MODELS_REFRESH))

            // body-less write needs the same-origin marker header
            assertEquals(HttpStatusCode.Forbidden, client.delete("/api/settings/runtime/MODELS_REFRESH_HOURS") {
                header(HttpHeaders.Cookie, admin)
            }.status)
            val reset = client.delete("/api/settings/runtime/MODELS_REFRESH_HOURS") {
                header(HttpHeaders.Cookie, admin); header("X-Requested-With", "XMLHttpRequest")
            }
            assertEquals(HttpStatusCode.OK, reset.status)
            assertEquals("default", json.decodeFromString<RuntimeSettingDto>(reset.bodyAsText()).source)
        } finally { file.delete() }
    }
}
