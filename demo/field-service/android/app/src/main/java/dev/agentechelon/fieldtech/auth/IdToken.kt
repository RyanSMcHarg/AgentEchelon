package dev.agentechelon.fieldtech.auth

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.util.Base64

/** Reads claims from an ID token without verifying it; the issuer's token endpoint is the trust. */
object IdToken {
    /** The `exp` claim in epoch ms, or null when the token cannot be read. */
    fun expiresAtMs(idToken: String): Long? = runCatching {
        val payload = idToken.split('.')[1]
        val decoded = String(Base64.getUrlDecoder().decode(payload.trimEnd('=')), Charsets.UTF_8)
        Json.parseToJsonElement(decoded).jsonObject["exp"]?.jsonPrimitive?.longOrNull?.times(1000)
    }.getOrNull()
}
