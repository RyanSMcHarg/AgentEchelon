package dev.agentechelon.fieldtech

import android.app.Application
import dev.agentechelon.fieldtech.auth.AuthStore
import dev.agentechelon.fieldtech.auth.OidcAuthService
import dev.agentechelon.fieldtech.aws.CredentialExchange
import dev.agentechelon.fieldtech.location.PositionPublisher
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/** Holds the app's single instances, built from the deployment settings in BuildConfig. */
class FieldTechApp : Application() {
    val http: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build()
    }

    val authStore: AuthStore by lazy { AuthStore(this) }

    val auth: OidcAuthService by lazy {
        OidcAuthService(
            store = authStore,
            http = http,
            discoveryUrl = BuildConfig.DISCOVERY_URL,
            clientId = BuildConfig.CLIENT_ID,
            redirectUri = BuildConfig.REDIRECT_URI,
            scopes = BuildConfig.SCOPES,
        )
    }

    val exchange: CredentialExchange by lazy { CredentialExchange(http, BuildConfig.PERSON_API_URL) }

    val publisher: PositionPublisher by lazy {
        PositionPublisher(http, BuildConfig.REGION, BuildConfig.TRACKER_NAME)
    }

    companion object {
        /** Every deployment setting is present. */
        val isConfigured: Boolean
            get() = listOf(
                BuildConfig.DISCOVERY_URL,
                BuildConfig.CLIENT_ID,
                BuildConfig.PERSON_API_URL,
                BuildConfig.REGION,
                BuildConfig.TRACKER_NAME,
            ).all { it.isNotBlank() }
    }
}
