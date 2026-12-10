package dev.agentechelon.fieldtech.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.agentechelon.fieldtech.R
import dev.agentechelon.fieldtech.tracking.TrackingStatus
import dev.agentechelon.fieldtech.tracking.TrackingStatus.Phase
import java.text.DateFormat
import java.util.Date

data class ScreenState(
    val configured: Boolean,
    val signedIn: Boolean,
    /** null: not asked yet; true: agreed; false: declined. */
    val consent: Boolean?,
    val busy: Boolean,
    val message: String?,
    val status: TrackingStatus,
)

/** The app's one screen: signed out, consent, or the tracking toggle. */
@Composable
fun FieldTechScreen(
    state: ScreenState,
    onSignIn: () -> Unit,
    onSignOut: () -> Unit,
    onConsent: (Boolean?) -> Unit,
    onStart: () -> Unit,
    onStop: () -> Unit,
) {
    Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(
            modifier = Modifier.safeDrawingPadding().padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineMedium)
            when {
                !state.configured -> Text(stringResource(R.string.not_configured))
                state.busy -> CircularProgressIndicator()
                !state.signedIn -> SignedOut(onSignIn)
                state.consent == null -> Consent(onConsent)
                state.consent == false -> Declined(onReview = { onConsent(null) })
                else -> Tracking(state.status, onStart, onStop)
            }
            state.message?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            if (state.configured && state.signedIn && !state.busy) {
                Spacer(Modifier.height(8.dp))
                TextButton(onClick = onSignOut) { Text(stringResource(R.string.sign_out)) }
            }
        }
    }
}

@Composable
private fun SignedOut(onSignIn: () -> Unit) {
    Text(stringResource(R.string.signed_out_intro))
    Button(onClick = onSignIn, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.sign_in)) }
}

@Composable
private fun Consent(onConsent: (Boolean?) -> Unit) {
    Text(stringResource(R.string.consent_title), style = MaterialTheme.typography.titleLarge)
    Text(stringResource(R.string.consent_body))
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Button(onClick = { onConsent(true) }) { Text(stringResource(R.string.consent_agree)) }
        OutlinedButton(onClick = { onConsent(false) }) { Text(stringResource(R.string.consent_decline)) }
    }
}

@Composable
private fun Declined(onReview: () -> Unit) {
    Text(stringResource(R.string.consent_declined))
    OutlinedButton(onClick = onReview) { Text(stringResource(R.string.consent_review)) }
}

@Composable
private fun Tracking(status: TrackingStatus, onStart: () -> Unit, onStop: () -> Unit) {
    val running = status.phase == Phase.Tracking || status.phase == Phase.Starting
    if (running) {
        Button(onClick = onStop, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.stop_tracking)) }
    } else {
        Button(onClick = onStart, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.start_tracking)) }
    }

    Text(stringResource(R.string.status_label), style = MaterialTheme.typography.titleMedium)
    Text(
        when (status.phase) {
            Phase.Idle -> stringResource(R.string.status_idle)
            Phase.Starting -> stringResource(R.string.status_starting)
            Phase.Tracking -> stringResource(R.string.status_tracking)
            Phase.Refused -> stringResource(R.string.status_refused)
            Phase.NoGps -> stringResource(R.string.status_no_gps)
            Phase.SignedOut -> stringResource(R.string.status_signed_out)
        },
        color = if (status.phase == Phase.Refused || status.phase == Phase.NoGps) {
            MaterialTheme.colorScheme.error
        } else {
            MaterialTheme.colorScheme.onBackground
        },
    )
    Text(
        status.lastPublishMs?.let {
            stringResource(R.string.last_publish, DateFormat.getTimeInstance(DateFormat.MEDIUM).format(Date(it)))
        } ?: stringResource(R.string.last_publish_never),
    )
    if (running) Text(stringResource(R.string.queued_positions, status.queued))
    status.lastError?.let { Text(stringResource(R.string.status_error, it), color = MaterialTheme.colorScheme.error) }
}
