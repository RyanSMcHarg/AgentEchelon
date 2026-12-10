package dev.agentechelon.fieldtech.location

import dev.agentechelon.fieldtech.aws.AwsCredentials
import dev.agentechelon.fieldtech.aws.SigV4Signer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** How one publish ended. */
sealed interface PublishResult {
    data object Ok : PublishResult

    /** Accepted, but the API reported per-update errors (it answers 200 with an `Errors` list). */
    data class PartialErrors(val detail: String) : PublishResult

    /** 403: the deployment refuses this person. [expiredToken] when the cause is expired credentials. */
    data class Forbidden(val expiredToken: Boolean, val detail: String) : PublishResult

    data class Failed(val status: Int, val detail: String) : PublishResult
}

/** Amazon Location `BatchUpdateDevicePosition`, signed with SigV4 as service `geo`. */
class PositionPublisher(
    private val http: OkHttpClient,
    region: String,
    trackerName: String,
) {
    private val host = "tracking.geo.$region.amazonaws.com"
    private val path = "/tracking/v0/trackers/${SigV4Signer.uriEncode(trackerName)}/positions"
    private val signer = SigV4Signer(service = "geo", region = region)

    suspend fun publish(credentials: AwsCredentials, deviceId: String, fixes: List<PositionFix>): PublishResult =
        withContext(Dispatchers.IO) {
            val body = PositionBatch.body(deviceId, fixes).toByteArray(Charsets.UTF_8)
            val signed = signer.sign(
                method = "POST",
                host = host,
                path = path,
                headers = mapOf("Content-Type" to CONTENT_TYPE),
                body = body,
                credentials = credentials,
            )
            val request = Request.Builder()
                .url("https://$host$path")
                .apply { signed.forEach { (k, v) -> header(k, v) } }
                .post(body.toRequestBody(CONTENT_TYPE.toMediaType()))
                .build()
            try {
                http.newCall(request).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    when {
                        resp.code == 403 -> PublishResult.Forbidden(
                            expiredToken = text.contains("ExpiredToken"),
                            detail = text.take(200),
                        )
                        !resp.isSuccessful -> PublishResult.Failed(resp.code, text.take(200))
                        hasErrors(text) -> PublishResult.PartialErrors(text.take(200))
                        else -> PublishResult.Ok
                    }
                }
            } catch (e: java.io.IOException) {
                PublishResult.Failed(0, e.message ?: e.javaClass.simpleName)
            }
        }

    private fun hasErrors(text: String): Boolean =
        Regex("\"Errors\"\\s*:\\s*\\[\\s*\\{").containsMatchIn(text)

    private companion object {
        const val CONTENT_TYPE = "application/json"
    }
}
