package dev.agentechelon.fieldtech.aws

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.time.Instant

/** What one exchange vends: credentials, when they end, and the person they act as. */
data class PositionSession(
    val credentials: AwsCredentials,
    /** Epoch ms the credentials expire; 0 when the answer gave no expiration. */
    val expiresAtMs: Long,
    /** The person id, used as the tracker's DeviceId. */
    val personId: String,
) {
    /** True once within [skewMs] of expiry. Without a known expiry, never (a 403 then re-exchanges). */
    fun nearExpiry(nowMs: Long, skewMs: Long = 2 * 60_000L): Boolean =
        expiresAtMs != 0L && nowMs >= expiresAtMs - skewMs
}

/** The exchange answered with a non-2xx status: a 4xx is a decision about this person, a 5xx an outage. */
class ExchangeRefusedException(val status: Int, message: String) : IOException(message)

/**
 * The deployment's credential exchange: `POST <personApiUrl>/exchange-credentials` with the ID token as
 * a bearer, the same request the repo's chat app and e2e helper send, asking for the `position`
 * capability alone.
 */
class CredentialExchange(
    private val http: OkHttpClient,
    personApiUrl: String,
) {
    private val url = personApiUrl.trimEnd('/') + "/exchange-credentials"

    suspend fun exchange(idToken: String): PositionSession = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $idToken")
            .post(REQUEST_BODY.toRequestBody(JSON_TYPE))
            .build()
        http.newCall(request).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ExchangeRefusedException(resp.code, errorMessage(text, resp.code))
            parse(text)
        }
    }

    companion object {
        /** The request body: this app asks for position publishing and nothing else. */
        const val REQUEST_BODY = """{"capabilities":["position"]}"""
        private val JSON_TYPE = "application/json".toMediaType()
        private val json = Json { ignoreUnknownKeys = true }

        /** Parses the exchange answer (STS casing: `AccessKeyId`, `SecretAccessKey`, ...). */
        fun parse(body: String): PositionSession {
            val root = json.parseToJsonElement(body).jsonObject
            val creds = root["credentials"]?.jsonObject
                ?: throw IOException("The exchange answer has no credentials")
            fun field(name: String) = creds[name]?.jsonPrimitive?.contentOrNull
                ?: throw IOException("The exchange answer has no $name")
            val userArn = root["userArn"]?.jsonPrimitive?.contentOrNull
                ?: throw IOException("The exchange answer has no userArn")
            return PositionSession(
                credentials = AwsCredentials(
                    accessKeyId = field("AccessKeyId"),
                    secretAccessKey = field("SecretAccessKey"),
                    sessionToken = creds["SessionToken"]?.jsonPrimitive?.contentOrNull,
                ),
                expiresAtMs = expirationMs(creds["Expiration"] as? JsonPrimitive),
                personId = personIdFromUserArn(userArn),
            )
        }

        /**
         * The person id is the segment after `/user/` in the AppInstanceUser ARN
         * (`arn:aws:chime:<region>:<account>:app-instance/<instance>/user/<person>`).
         */
        fun personIdFromUserArn(userArn: String): String {
            val marker = "/user/"
            val at = userArn.indexOf(marker)
            require(at >= 0) { "userArn has no /user/ segment" }
            val id = userArn.substring(at + marker.length)
            require(id.isNotEmpty() && !id.contains('/')) { "userArn has no person id after /user/" }
            return id
        }

        /** ISO-8601 string, or epoch seconds or milliseconds as a number; 0 when absent or unreadable. */
        internal fun expirationMs(value: JsonPrimitive?): Long {
            if (value == null) return 0L
            if (value.isString) {
                val s = value.content
                return runCatching { Instant.parse(s).toEpochMilli() }.getOrElse {
                    s.toDoubleOrNull()?.let(::epochMs) ?: 0L
                }
            }
            return value.doubleOrNull?.let(::epochMs) ?: 0L
        }

        private fun epochMs(n: Double): Long = if (n > 1e12) n.toLong() else (n * 1000).toLong()

        private fun errorMessage(text: String, status: Int): String =
            runCatching {
                (json.parseToJsonElement(text) as? JsonObject)?.get("error")?.jsonPrimitive?.contentOrNull
            }.getOrNull() ?: "Credential exchange failed: $status"
    }
}
