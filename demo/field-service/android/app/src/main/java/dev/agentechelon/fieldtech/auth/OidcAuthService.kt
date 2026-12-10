package dev.agentechelon.fieldtech.auth

import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException

/**
 * Authorization code + PKCE against any OIDC issuer, endpoints read from its discovery document:
 *
 *  1. [buildAuthorizeUri] opens in Custom Tabs; a fresh PKCE verifier is parked in [AuthStore].
 *  2. The issuer redirects to [redirectUri] with a `code`; [handleRedirect] exchanges it at the
 *     token endpoint and stores the tokens.
 *  3. [freshIdToken] refreshes the ID token with the refresh token when it nears expiry.
 */
class OidcAuthService(
    private val store: AuthStore,
    private val http: OkHttpClient,
    private val discoveryUrl: String,
    private val clientId: String,
    private val redirectUri: String,
    private val scopes: String,
) {
    private val json = Json { ignoreUnknownKeys = true }
    private val discoveryLock = Mutex()
    private val refreshLock = Mutex()

    @Volatile
    private var endpoints: OidcEndpoints? = null

    fun isSignedIn(): Boolean = store.isSignedIn()

    private suspend fun endpoints(): OidcEndpoints = discoveryLock.withLock {
        endpoints ?: withContext(Dispatchers.IO) {
            val req = Request.Builder().url(discoveryUrl).get().build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) throw IOException("Discovery document: HTTP ${resp.code}")
                OidcDiscovery.parse(resp.body?.string().orEmpty())
            }
        }.also { endpoints = it }
    }

    /** The authorization request URL; also parks a new PKCE verifier for the redirect. */
    suspend fun buildAuthorizeUri(): Uri {
        val pkce = Pkce.generate()
        store.setPendingVerifier(pkce.verifier)
        return Uri.parse(endpoints().authorizationEndpoint).buildUpon()
            .appendQueryParameter("response_type", "code")
            .appendQueryParameter("client_id", clientId)
            .appendQueryParameter("redirect_uri", redirectUri)
            .appendQueryParameter("scope", scopes)
            .appendQueryParameter("code_challenge", pkce.challenge)
            .appendQueryParameter("code_challenge_method", "S256")
            .build()
    }

    fun matchesRedirect(uri: Uri): Boolean = redirectUri.startsWith("${uri.scheme}://${uri.host}")

    /** Completes sign-in from the redirect: success only when a `code` is present and the exchange succeeds. */
    suspend fun handleRedirect(uri: Uri): Result<Unit> {
        uri.getQueryParameter("error")?.let {
            store.setPendingVerifier(null)
            return Result.failure(IOException(it))
        }
        val code = uri.getQueryParameter("code")
            ?: return Result.failure(IOException("no authorization code in the redirect"))
        val verifier = store.pendingVerifier()
            ?: return Result.failure(IOException("no sign-in was in progress"))
        return runCatching {
            tokenRequest(
                "grant_type" to "authorization_code",
                "client_id" to clientId,
                "code" to code,
                "redirect_uri" to redirectUri,
                "code_verifier" to verifier,
            )
            store.setPendingVerifier(null)
        }
    }

    /**
     * The current ID token, refreshed first when it is near expiry. Null when signed out, or when the
     * token has expired and cannot be refreshed (the caller treats that as signed out).
     */
    suspend fun freshIdToken(): String? = refreshLock.withLock {
        if (!store.isSignedIn()) return@withLock null
        if (!store.isExpired()) return@withLock store.idToken()
        val refresh = store.refreshToken() ?: return@withLock null
        runCatching {
            tokenRequest(
                "grant_type" to "refresh_token",
                "client_id" to clientId,
                "refresh_token" to refresh,
            )
        }
        if (store.isExpired()) null else store.idToken()
    }

    fun signOut() = store.signOut()

    private suspend fun tokenRequest(vararg fields: Pair<String, String>) {
        val tokenEndpoint = endpoints().tokenEndpoint
        withContext(Dispatchers.IO) {
            val form = FormBody.Builder().apply { fields.forEach { (k, v) -> add(k, v) } }.build()
            val req = Request.Builder().url(tokenEndpoint).post(form).build()
            http.newCall(req).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw IOException("Token endpoint: HTTP ${resp.code}")
                val root = json.parseToJsonElement(text).jsonObject
                val idToken = root["id_token"]?.jsonPrimitive?.contentOrNull
                    ?: throw IOException("The token response has no id_token")
                val refresh = root["refresh_token"]?.jsonPrimitive?.contentOrNull
                val expiresIn = root["expires_in"]?.jsonPrimitive?.longOrNull ?: 3600L
                val expiresAt = IdToken.expiresAtMs(idToken)
                    ?: (System.currentTimeMillis() + expiresIn * 1000L)
                store.setTokens(idToken, refresh, expiresAt)
            }
        }
    }
}
