package org.claudeproxy.api

import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.put
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import org.claudeproxy.auth.requirePermission
import org.claudeproxy.auth.requireSameOriginWrite
import org.claudeproxy.config.RuntimeSettings
import org.claudeproxy.model.Permission

/** `{"value": …}` — a JSON string, number or boolean; it is validated against the setting's type. */
@Serializable
data class RuntimeSettingRequest(val value: JsonElement = JsonNull)

/**
 * Runtime settings (mounted under `/api`): every operational knob with its env value, override
 * and effective value. Admin only. Writes apply live; DELETE drops the override so the env value
 * (or the default) applies again.
 */
fun Route.runtimeSettingsRoutes(trustedHosts: Set<String> = emptySet()) {
    get("/settings/runtime") {
        call.requirePermission(Permission.ADMIN)
        call.respond(RuntimeSettings.list())
    }
    put("/settings/runtime/{key}") {
        call.requirePermission(Permission.ADMIN)
        val setting = RuntimeSettings.find(call.parameters["key"].orEmpty())
            ?: return@put call.respond(HttpStatusCode.NotFound, MessageResponse("unknown setting"))
        val req = runCatching { call.receive<RuntimeSettingRequest>() }.getOrNull()
        val raw = (req?.value as? JsonPrimitive)?.takeUnless { it is JsonNull }?.content
            ?: return@put call.respond(HttpStatusCode.BadRequest, MessageResponse("value required"))
        try {
            RuntimeSettings.set(setting, raw)
        } catch (e: IllegalArgumentException) {
            return@put call.respond(HttpStatusCode.BadRequest, MessageResponse(e.message ?: "invalid value"))
        }
        call.respond(RuntimeSettings.describe(setting))
    }
    delete("/settings/runtime/{key}") {
        call.requirePermission(Permission.ADMIN)
        // Body-less write: same CSRF guard as the other body-less admin actions.
        call.requireSameOriginWrite(trustedHosts)
        val setting = RuntimeSettings.find(call.parameters["key"].orEmpty())
            ?: return@delete call.respond(HttpStatusCode.NotFound, MessageResponse("unknown setting"))
        RuntimeSettings.reset(setting)
        call.respond(RuntimeSettings.describe(setting))
    }
}
