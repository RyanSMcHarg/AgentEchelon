package dev.agentechelon.fieldtech.tracking

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update

/** What the screen shows about tracking. The service writes it; the screen reads it. */
data class TrackingStatus(
    val phase: Phase = Phase.Idle,
    /** Epoch ms of the last accepted publish, or null. */
    val lastPublishMs: Long? = null,
    /** The last publish failure's detail while it is retrying, or null. */
    val lastError: String? = null,
    val queued: Int = 0,
) {
    enum class Phase { Idle, Starting, Tracking, Refused, NoGps, SignedOut }
}

object TrackingState {
    private val _status = MutableStateFlow(TrackingStatus())
    val status: StateFlow<TrackingStatus> = _status

    fun update(transform: (TrackingStatus) -> TrackingStatus) = _status.update(transform)
}
