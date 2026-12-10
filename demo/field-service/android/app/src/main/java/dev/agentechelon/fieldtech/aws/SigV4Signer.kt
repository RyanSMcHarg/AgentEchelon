package dev.agentechelon.fieldtech.aws

import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** Temporary AWS credentials, as the credential exchange vends them. */
data class AwsCredentials(
    val accessKeyId: String,
    val secretAccessKey: String,
    val sessionToken: String? = null,
)

/**
 * AWS Signature Version 4 for one service in one region, with no AWS SDK dependency.
 *
 * [sign] returns the headers to add to the request: `X-Amz-Date`, `X-Amz-Security-Token` when the
 * credentials carry one, and `Authorization`. The `host` header and every header passed in are signed.
 * [path] is the path as it goes on the wire (already percent-encoded); for every service except S3
 * the canonical form encodes each segment once more, which [canonicalUri] does.
 */
class SigV4Signer(private val service: String, private val region: String) {

    fun sign(
        method: String,
        host: String,
        path: String,
        headers: Map<String, String>,
        body: ByteArray,
        credentials: AwsCredentials,
        now: Instant = Instant.now(),
        query: Map<String, String> = emptyMap(),
    ): Map<String, String> {
        val amzDate = AMZ_DATE.format(now)
        val date = amzDate.substring(0, 8)

        val added = linkedMapOf("X-Amz-Date" to amzDate)
        credentials.sessionToken?.let { added["X-Amz-Security-Token"] = it }

        val toSign = buildMap<String, String> {
            put("host", host)
            headers.forEach { (k, v) -> put(k.lowercase(), v) }
            added.forEach { (k, v) -> put(k.lowercase(), v) }
        }
        val canonical = canonicalRequest(method, path, query, toSign, hex(sha256(body)))
        val scope = "$date/$region/$service/aws4_request"
        val stringToSign = stringToSign(amzDate, scope, canonical)
        val signature = hex(hmac(signingKey(credentials.secretAccessKey, date, region, service), stringToSign))

        added["Authorization"] = "$ALGORITHM Credential=${credentials.accessKeyId}/$scope, " +
            "SignedHeaders=${signedHeaders(toSign)}, Signature=$signature"
        return added
    }

    companion object {
        const val ALGORITHM = "AWS4-HMAC-SHA256"

        private val AMZ_DATE: DateTimeFormatter =
            DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'").withZone(ZoneOffset.UTC)

        /** Lowercase names, sorted; values trimmed with inner runs of spaces collapsed. */
        internal fun canonicalRequest(
            method: String,
            path: String,
            query: Map<String, String>,
            headers: Map<String, String>,
            payloadHash: String,
        ): String {
            val sorted = headers.entries
                .map { it.key.lowercase() to it.value.trim().replace(Regex(" +"), " ") }
                .sortedBy { it.first }
            val canonicalHeaders = sorted.joinToString("") { "${it.first}:${it.second}\n" }
            val canonicalQuery = query.entries
                .map { uriEncode(it.key) to uriEncode(it.value) }
                .sortedWith(compareBy({ it.first }, { it.second }))
                .joinToString("&") { "${it.first}=${it.second}" }
            return listOf(
                method.uppercase(),
                canonicalUri(path),
                canonicalQuery,
                canonicalHeaders,
                sorted.joinToString(";") { it.first },
                payloadHash,
            ).joinToString("\n")
        }

        internal fun canonicalUri(path: String): String {
            if (path.isEmpty() || path == "/") return "/"
            return path.split("/").joinToString("/") { uriEncode(it) }
        }

        internal fun stringToSign(amzDate: String, scope: String, canonicalRequest: String): String =
            listOf(ALGORITHM, amzDate, scope, hex(sha256(canonicalRequest.toByteArray()))).joinToString("\n")

        internal fun signingKey(secret: String, date: String, region: String, service: String): ByteArray {
            val kDate = hmac("AWS4$secret".toByteArray(), date)
            val kRegion = hmac(kDate, region)
            val kService = hmac(kRegion, service)
            return hmac(kService, "aws4_request")
        }

        private fun signedHeaders(headers: Map<String, String>): String =
            headers.keys.map { it.lowercase() }.sorted().joinToString(";")

        /** RFC 3986 encoding: unreserved characters stay, everything else is %XX in uppercase hex. */
        internal fun uriEncode(value: String): String {
            val out = StringBuilder()
            for (b in value.toByteArray(Charsets.UTF_8)) {
                val c = b.toInt() and 0xff
                if ((c in 'A'.code..'Z'.code) || (c in 'a'.code..'z'.code) || (c in '0'.code..'9'.code) ||
                    c == '-'.code || c == '_'.code || c == '.'.code || c == '~'.code
                ) {
                    out.append(c.toChar())
                } else {
                    out.append('%').append(HEX_UPPER[c shr 4]).append(HEX_UPPER[c and 0x0f])
                }
            }
            return out.toString()
        }

        private const val HEX_UPPER = "0123456789ABCDEF"

        internal fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)

        private fun hmac(key: ByteArray, data: String): ByteArray =
            Mac.getInstance("HmacSHA256").run {
                init(SecretKeySpec(key, "HmacSHA256"))
                doFinal(data.toByteArray(Charsets.UTF_8))
            }

        internal fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }
    }
}
