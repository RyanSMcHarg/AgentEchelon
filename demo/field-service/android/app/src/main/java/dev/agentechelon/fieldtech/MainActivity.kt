package dev.agentechelon.fieldtech

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import dev.agentechelon.fieldtech.tracking.LocationTrackerService
import dev.agentechelon.fieldtech.tracking.TrackingState
import dev.agentechelon.fieldtech.tracking.TrackingStatus.Phase
import dev.agentechelon.fieldtech.ui.FieldTechScreen
import dev.agentechelon.fieldtech.ui.ScreenState
import dev.agentechelon.fieldtech.ui.theme.FieldTechTheme
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val app get() = application as FieldTechApp

    private var signedIn by mutableStateOf(false)
    private var consent by mutableStateOf<Boolean?>(null)
    private var busy by mutableStateOf(false)
    private var message by mutableStateOf<String?>(null)

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { grants ->
        // Notifications are optional; fine location is what tracking needs.
        if (grants[Manifest.permission.ACCESS_FINE_LOCATION] == true) {
            message = null
            LocationTrackerService.start(this)
        } else {
            message = getString(R.string.location_permission_denied)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        refreshAuthState()
        handleRedirect(intent)

        setContent {
            val status by TrackingState.status.collectAsState()
            LaunchedEffect(status.phase) {
                if (status.phase == Phase.SignedOut) {
                    app.auth.signOut()
                    refreshAuthState()
                    message = getString(R.string.status_signed_out)
                    TrackingState.update { it.copy(phase = Phase.Idle) }
                }
            }
            FieldTechTheme {
                FieldTechScreen(
                    state = ScreenState(
                        configured = FieldTechApp.isConfigured,
                        signedIn = signedIn,
                        consent = consent,
                        busy = busy,
                        message = message,
                        status = status,
                    ),
                    onSignIn = ::signIn,
                    onSignOut = ::signOut,
                    onConsent = ::recordConsent,
                    onStart = ::startTracking,
                    onStop = { LocationTrackerService.stop(this) },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleRedirect(intent)
    }

    private fun refreshAuthState() {
        signedIn = app.auth.isSignedIn()
        consent = app.authStore.locationConsent()
    }

    private fun signIn() {
        busy = true
        message = null
        lifecycleScope.launch {
            runCatching { app.auth.buildAuthorizeUri() }
                .onSuccess { CustomTabsIntent.Builder().build().launchUrl(this@MainActivity, it) }
                .onFailure { message = getString(R.string.sign_in_failed, it.message ?: "") }
            busy = false
        }
    }

    private fun handleRedirect(intent: Intent?) {
        val uri = intent?.data ?: return
        if (!app.auth.matchesRedirect(uri)) return
        setIntent(Intent(intent).setData(null))
        busy = true
        lifecycleScope.launch {
            app.auth.handleRedirect(uri)
                .onSuccess { message = null }
                .onFailure { message = getString(R.string.sign_in_failed, it.message ?: "") }
            refreshAuthState()
            busy = false
        }
    }

    private fun signOut() {
        LocationTrackerService.stop(this)
        app.auth.signOut()
        refreshAuthState()
        message = null
    }

    private fun recordConsent(agreed: Boolean?) {
        app.authStore.setLocationConsent(agreed)
        consent = agreed
    }

    private fun startTracking() {
        val needed = buildList {
            add(Manifest.permission.ACCESS_FINE_LOCATION)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
        }
        val missing = needed.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            message = null
            LocationTrackerService.start(this)
        } else {
            // ACCESS_COARSE_LOCATION goes with FINE so the system dialog offers the precise choice.
            val request = if (Manifest.permission.ACCESS_FINE_LOCATION in missing) {
                missing + Manifest.permission.ACCESS_COARSE_LOCATION
            } else {
                missing
            }
            permissionLauncher.launch(request.toTypedArray())
        }
    }
}
