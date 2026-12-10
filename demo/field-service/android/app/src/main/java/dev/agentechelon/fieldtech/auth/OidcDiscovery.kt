package dev.agentechelon.fieldtech.auth

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException

/** The two endpoints this app uses from an issuer's discovery document. */
data class OidcEndpoints(
    val authorizationEndpoint: String,
    val tokenEndpoint: String,
)

object OidcDiscovery {
    private val json = Json { ignoreUnknownKeys = true }

    /** Parses `/.well-known/openid-configuration`; both endpoints must be present and https. */
    fun parse(body: String): OidcEndpoints {
        val root = json.parseToJsonElement(body).jsonObject
        fun endpoint(name: String): String {
            val value = root[name]?.jsonPrimitive?.contentOrNull
                ?: throw IOException("The discovery document has no $name")
            if (!value.startsWith("https://")) throw IOException("$name is not an https URL")
            return value
        }
        return OidcEndpoints(
            authorizationEndpoint = endpoint("authorization_endpoint"),
            tokenEndpoint = endpoint("token_endpoint"),
        )
    }
}
