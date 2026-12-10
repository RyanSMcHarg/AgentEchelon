package dev.agentechelon.fieldtech.auth

import android.content.Context

/**
 * Sign-in state: the ID and refresh tokens, the ID token's expiry, the in-flight PKCE verifier (kept
 * across the Custom Tabs round trip, where the activity may be recreated), and the location consent.
 *
 * Stored in app-private SharedPreferences (MODE_PRIVATE, backups off in the manifest), not
 * EncryptedSharedPreferences. No position is ever stored here or anywhere on the phone.
 */
class AuthStore(context: Context) {
    private val prefs = context.getSharedPreferences("auth", Context.MODE_PRIVATE)

    fun idToken(): String? = prefs.getString(KEY_ID_TOKEN, null)

    fun refreshToken(): String? = prefs.getString(KEY_REFRESH, null)

    fun isSignedIn(): Boolean = idToken() != null

    /** True once the ID token is within [skewMs] of expiry (or past it). */
    fun isExpired(nowMs: Long = System.currentTimeMillis(), skewMs: Long = 60_000L): Boolean {
        val expiresAt = prefs.getLong(KEY_EXPIRES_AT, 0L)
        return expiresAt != 0L && nowMs >= expiresAt - skewMs
    }

    /** Persists a token set; [refreshToken] is kept when null (a refresh grant may not re-issue one). */
    fun setTokens(idToken: String, refreshToken: String?, expiresAtMs: Long) {
        prefs.edit().apply {
            putString(KEY_ID_TOKEN, idToken)
            if (refreshToken != null) putString(KEY_REFRESH, refreshToken)
            putLong(KEY_EXPIRES_AT, expiresAtMs)
            apply()
        }
    }

    fun pendingVerifier(): String? = prefs.getString(KEY_VERIFIER, null)

    fun setPendingVerifier(verifier: String?) {
        prefs.edit().apply {
            if (verifier == null) remove(KEY_VERIFIER) else putString(KEY_VERIFIER, verifier)
            apply()
        }
    }

    /** null: not asked yet; true: agreed; false: declined. */
    fun locationConsent(): Boolean? =
        if (prefs.contains(KEY_CONSENT)) prefs.getBoolean(KEY_CONSENT, false) else null

    fun setLocationConsent(agreed: Boolean?) {
        prefs.edit().apply {
            if (agreed == null) remove(KEY_CONSENT) else putBoolean(KEY_CONSENT, agreed)
            apply()
        }
    }

    /** Clears the session. Consent is the person's answer, so it is cleared too: the next sign-in asks again. */
    fun signOut() {
        prefs.edit().clear().apply()
    }

    private companion object {
        const val KEY_ID_TOKEN = "id_token"
        const val KEY_REFRESH = "refresh_token"
        const val KEY_EXPIRES_AT = "expires_at"
        const val KEY_VERIFIER = "pkce_verifier"
        const val KEY_CONSENT = "location_consent"
    }
}
