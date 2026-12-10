package dev.agentechelon.fieldtech.auth

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/**
 * PKCE (RFC 7636) parameters for the authorization-code grant. The app client is public (no secret),
 * so PKCE is what binds the redirected `code` to this app.
 */
data class Pkce(val verifier: String, val challenge: String) {
    companion object {
        private val encoder = Base64.getUrlEncoder().withoutPadding()

        fun generate(): Pkce {
            val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
            return fromVerifier(encoder.encodeToString(bytes))
        }

        /** S256: the challenge is base64url(SHA-256(verifier)) without padding. */
        fun fromVerifier(verifier: String): Pkce {
            val digest = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII))
            return Pkce(verifier, encoder.encodeToString(digest))
        }
    }
}
