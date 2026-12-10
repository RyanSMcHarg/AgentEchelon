package dev.agentechelon.fieldtech.tracking

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import dev.agentechelon.fieldtech.FieldTechApp
import dev.agentechelon.fieldtech.MainActivity
import dev.agentechelon.fieldtech.R
import dev.agentechelon.fieldtech.aws.ExchangeRefusedException
import dev.agentechelon.fieldtech.aws.PositionSession
import dev.agentechelon.fieldtech.location.PositionBatch
import dev.agentechelon.fieldtech.location.PositionFix
import dev.agentechelon.fieldtech.location.PositionQueue
import dev.agentechelon.fieldtech.location.PublishResult
import dev.agentechelon.fieldtech.tracking.TrackingStatus.Phase
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Foreground service (type location) that reads GPS through the framework LocationManager, with no
 * Play Services dependency, and publishes each fix to the deployment's Amazon Location tracker.
 *
 * Fixes wait in memory ([PositionQueue]) and go out in batches of at most [PositionBatch.MAX_UPDATES]:
 * every [FLUSH_INTERVAL_MS], or as soon as a full batch is queued. Nothing is written to disk. The
 * tracker's device id is the person id the credential exchange names.
 */
class LocationTrackerService : Service(), LocationListener {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val queue = PositionQueue()
    private val flushNow = Channel<Unit>(Channel.CONFLATED)
    private var locationManager: LocationManager? = null
    private var publishJob: Job? = null
    private var session: PositionSession? = null
    private var stopping = false

    private val app get() = application as FieldTechApp

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopTracking(flush = true, endPhase = Phase.Idle)
        } else if (publishJob == null) {
            startTracking()
        }
        // Not sticky: tracking runs only from the technician's own Start, never from a restart.
        return START_NOT_STICKY
    }

    private fun startTracking() {
        if (app.authStore.locationConsent() != true || !app.auth.isSignedIn()) {
            stopSelf()
            return
        }
        TrackingState.update { TrackingStatus(phase = Phase.Starting) }
        try {
            // Android 10+ takes the type at start; 14+ throws for a location service without it.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, buildNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else {
                startForeground(NOTIF_ID, buildNotification())
            }
        } catch (e: Exception) {
            Log.e(TAG, "startForeground failed", e)
            stopTracking(flush = false, endPhase = Phase.Idle)
            return
        }

        val lm = getSystemService(Context.LOCATION_SERVICE) as LocationManager
        locationManager = lm
        try {
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, MIN_TIME_MS, MIN_DIST_M, this, Looper.getMainLooper())
        } catch (e: SecurityException) {
            // Fine location not granted (e.g. the technician picked "Approximate").
            Log.w(TAG, "fine location not granted", e)
            stopTracking(flush = false, endPhase = Phase.Idle)
            return
        } catch (e: IllegalArgumentException) {
            Log.w(TAG, "no GPS provider", e)
            stopTracking(flush = false, endPhase = Phase.NoGps)
            return
        }

        TrackingState.update { it.copy(phase = Phase.Tracking) }
        publishJob = scope.launch {
            while (isActive) {
                withTimeoutOrNull(FLUSH_INTERVAL_MS) { flushNow.receive() }
                flush()
            }
        }
    }

    override fun onLocationChanged(location: Location) {
        queue.add(
            PositionFix(
                latitude = location.latitude,
                longitude = location.longitude,
                accuracyM = if (location.hasAccuracy()) location.accuracy.toDouble() else null,
                timeMs = location.time,
            ),
        )
        val size = queue.size()
        TrackingState.update { it.copy(queued = size) }
        if (size >= PositionBatch.MAX_UPDATES) flushNow.trySend(Unit)
    }

    /** Publishes queued fixes, a batch at a time, until the queue is empty or a publish fails. */
    private suspend fun flush() {
        while (true) {
            val batch = queue.take()
            if (batch.isEmpty()) return
            val current = currentSession() ?: run { queue.putBack(batch, now()); return }
            when (val result = app.publisher.publish(current.credentials, current.personId, batch)) {
                PublishResult.Ok -> TrackingState.update {
                    it.copy(lastPublishMs = now(), lastError = null, queued = queue.size())
                }
                is PublishResult.PartialErrors -> TrackingState.update {
                    it.copy(lastPublishMs = now(), lastError = result.detail, queued = queue.size())
                }
                is PublishResult.Forbidden -> {
                    if (result.expiredToken) {
                        session = null
                        queue.putBack(batch, now())
                        return
                    }
                    Log.w(TAG, "tracker refused this person: ${result.detail}")
                    endFromWorker(Phase.Refused)
                    return
                }
                is PublishResult.Failed -> {
                    queue.putBack(batch, now())
                    val detail = if (result.status == 0) result.detail else "HTTP ${result.status}"
                    TrackingState.update { it.copy(lastError = detail, queued = queue.size()) }
                    return
                }
            }
        }
    }

    /** The exchanged credentials, re-exchanged (with a refreshed ID token) before they expire. */
    private suspend fun currentSession(): PositionSession? {
        session?.takeIf { !it.nearExpiry(now()) }?.let { return it }
        val idToken = app.auth.freshIdToken()
        if (idToken == null) {
            endFromWorker(Phase.SignedOut)
            return null
        }
        return try {
            app.exchange.exchange(idToken).also { session = it }
        } catch (e: ExchangeRefusedException) {
            when {
                e.status == 401 -> endFromWorker(Phase.SignedOut)
                e.status in 400..499 -> endFromWorker(Phase.Refused)
                else -> TrackingState.update { it.copy(lastError = e.message) }
            }
            null
        } catch (e: Exception) {
            TrackingState.update { it.copy(lastError = e.message ?: e.javaClass.simpleName) }
            null
        }
    }

    private fun endFromWorker(phase: Phase) {
        scope.launch(Dispatchers.Main) { stopTracking(flush = false, endPhase = phase) }
    }

    /**
     * Stops GPS first, so nothing after Stop is read. With [flush], the fixes taken before Stop get
     * one last bounded attempt; whatever is left is dropped, never kept.
     */
    private fun stopTracking(flush: Boolean, endPhase: Phase) {
        if (stopping) return
        stopping = true
        try {
            locationManager?.removeUpdates(this)
        } catch (_: Exception) {
        }
        val job = publishJob
        publishJob = null
        scope.launch {
            job?.cancelAndJoin()
            if (flush && endPhase == Phase.Idle) withTimeoutOrNull(FINAL_FLUSH_MS) { flush() }
            queue.clear()
            session = null
            TrackingState.update { it.copy(phase = endPhase, queued = 0, lastError = null) }
            launch(Dispatchers.Main) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
    }

    private fun buildNotification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.tracking_channel_name), NotificationManager.IMPORTANCE_LOW),
        )
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setContentTitle(getString(R.string.tracking_notification_title))
            .setContentText(getString(R.string.tracking_notification_text))
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setOngoing(true)
            .setContentIntent(open)
            .build()
    }

    override fun onDestroy() {
        try {
            locationManager?.removeUpdates(this)
        } catch (_: Exception) {
        }
        queue.clear()
        scope.cancel()
        TrackingState.update {
            if (it.phase == Phase.Tracking || it.phase == Phase.Starting) it.copy(phase = Phase.Idle, queued = 0) else it
        }
        super.onDestroy()
    }

    private fun now() = System.currentTimeMillis()

    companion object {
        private const val TAG = "FieldTechTracker"
        private const val CHANNEL = "location_sharing"
        private const val NOTIF_ID = 1001
        private const val MIN_TIME_MS = 3_000L
        private const val MIN_DIST_M = 15f
        private const val FLUSH_INTERVAL_MS = 10_000L
        private const val FINAL_FLUSH_MS = 5_000L
        private const val ACTION_STOP = "dev.agentechelon.fieldtech.STOP"

        fun start(context: Context) {
            context.startForegroundService(Intent(context, LocationTrackerService::class.java))
        }

        fun stop(context: Context) {
            context.startService(Intent(context, LocationTrackerService::class.java).setAction(ACTION_STOP))
        }
    }
}
