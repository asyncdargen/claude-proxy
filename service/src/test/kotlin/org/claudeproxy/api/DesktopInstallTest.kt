package org.claudeproxy.api

import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.server.routing.route
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.test.*

/** The Claude Desktop quick installers: served with the gateway base baked in, and the shell one actually works. */
class DesktopInstallTest {
    private fun scripts(): Pair<String, String> {
        var sh = ""; var ps = ""
        testApplication {
            application { routing { route("/api") { installRoutes("https://proxy.example.com") } } }
            sh = client.get("/api/install-desktop.sh").bodyAsText()
            ps = client.get("/api/install-desktop.ps1").bodyAsText()
        }
        return sh to ps
    }

    @Test
    fun `scripts carry the gateway base and no placeholder`() {
        val (sh, ps) = scripts()
        assertTrue(sh.startsWith("#!/usr/bin/env bash"))
        assertContains(sh, "BASE=\"\${2:-https://proxy.example.com/gateway}\"")
        assertContains(ps, "[string]\$Base = \"https://proxy.example.com/gateway\"")
        assertFalse("__BASE__" in sh || "__BASE__" in ps)
    }

    @Test
    fun `bash installer writes the applied profile and backs up the old one`() {
        if (File("/bin/bash").exists().not() || runCatching { ProcessBuilder("python3", "-V").start().waitFor() }.getOrNull() != 0) return
        val (sh, _) = scripts()
        val home = kotlin.io.path.createTempDirectory("desk").toFile()
        try {
            val dir = if (System.getProperty("os.name").startsWith("Mac")) File(home, "Library/Application Support/Claude-3p/configLibrary")
            else File(home, ".config/Claude-3p/configLibrary")
            dir.mkdirs()
            File(dir, "_meta.json").writeText("""{"appliedId":"p1"}""")
            File(dir, "p1.json").writeText("{}")
            val script = File(home, "i.sh").apply { writeText(sh) }
            val p = ProcessBuilder("bash", script.path, "cxp_tok").redirectErrorStream(true)
                .apply { environment()["HOME"] = home.path; environment().remove("XDG_CONFIG_HOME") }.start()
            assertTrue(p.waitFor(30, TimeUnit.SECONDS))
            val out = p.inputStream.bufferedReader().readText()
            assertEquals(0, p.exitValue(), out)
            val cfg = Json.parseToJsonElement(File(dir, "p1.json").readText()).jsonObject
            assertEquals("https://proxy.example.com/gateway", cfg["inferenceGatewayBaseUrl"]!!.jsonPrimitive.content)
            assertEquals("cxp_tok", cfg["inferenceGatewayApiKey"]!!.jsonPrimitive.content)
            assertEquals("proxy.example.com Gateway", cfg["deploymentDisplayName"]!!.jsonPrimitive.content)
            assertEquals(1, dir.listFiles()!!.count { it.name.startsWith("p1.json.bak-") })
        } finally { home.deleteRecursively() }
    }
}
