package com.alaarab.mutter.sharing

import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjection
import com.alaarab.mutter.bestEffort
import com.alaarab.mutter.data.AppStore
import com.alaarab.mutter.data.Channel
import com.alaarab.mutter.data.MediaState
import com.alaarab.mutter.data.SessionState
import com.alaarab.mutter.protocol.MumbleConnection
import java.util.UUID
import kotlin.coroutines.resume
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer
import org.webrtc.VideoSource
import org.webrtc.VideoTrack

data class OwnScreenShare(
    val id: String,
    val title: String,
    val width: Int,
    val height: Int,
    val viewers: Int = 0,
)

class ScreenSharer(
    private val context: Context,
    private val runtime: WebRtcRuntime,
    private val store: AppStore,
    private val client: MumbleConnection,
    private val signals: SignalChannel,
) {
    val sharing = MutableStateFlow<OwnScreenShare?>(null)
    val problem = MutableStateFlow<String?>(null)

    private class ViewerConnection(val connection: PeerConnection, val tag: Long?) {
        var descriptionSent = false
        var answered = false
        var connected = false
        val gatheringComplete = CompletableDeferred<Unit>()
        val waitingCandidates = mutableListOf<IceCandidate>()
        val lateCandidates = mutableListOf<IceCandidate>()
        var trickle: Job? = null
    }

    private class Capture(
        val id: String,
        val channel: Channel,
        val capturer: VideoCapturer,
        val textureHelper: SurfaceTextureHelper,
        val source: VideoSource,
        val track: VideoTrack,
        val streamId: String,
    ) {
        val announced = mutableSetOf<Int>()
        val viewers = mutableMapOf<Int, ViewerConnection>()
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val watchLimiter = WatchLimiter()
    private var capture: Capture? = null

    init {
        signals.listen(::handle)
        scope.launch { client.state.collect(::followSession) }
    }

    val isSharing: Boolean
        get() = capture != null

    fun startProjection(permission: Intent): Boolean {
        val metrics = context.resources.displayMetrics
        val size = captureSize(metrics.widthPixels, metrics.heightPixels)
        val capturer =
            ScreenCapturerAndroid(
                permission,
                object : MediaProjection.Callback() {
                    override fun onStop() {
                        scope.launch { stop() }
                    }
                },
            )
        return start(capturer, size.first, size.second, PROJECTION_FRAMES_PER_SECOND, TITLE)
    }

    fun start(
        capturer: VideoCapturer,
        width: Int,
        height: Int,
        framesPerSecond: Int,
        title: String,
    ): Boolean {
        if (capture != null) return true
        val state = client.state.value
        val channel = state.channel
        if (!state.mediaReady || state.self == null || channel == null) {
            problem.value =
                if (state.connected) "Sharing is paused until you are back in your channel."
                else "Connect to a server before sharing your screen."
            capturer.dispose()
            return false
        }
        val factory = runtime.factory
        val textureHelper =
            SurfaceTextureHelper.create("MutterScreenCapture", runtime.egl.eglBaseContext)
        val source = factory.createVideoSource(true)
        val started =
            runCatching {
                    capturer.initialize(textureHelper, context, source.capturerObserver)
                    capturer.startCapture(width, height, framesPerSecond)
                }
                .isSuccess
        if (!started) {
            problem.value = "Your screen couldn't be captured."
            capturer.dispose()
            source.dispose()
            textureHelper.dispose()
            return false
        }
        val id = UUID.randomUUID().toString().replace("-", "").take(SHARE_ID_LENGTH)
        val track = factory.createVideoTrack("screen-$id", source)
        capture = Capture(id, channel, capturer, textureHelper, source, track, "mutter-$id")
        problem.value = null
        sharing.value = OwnScreenShare(id, title, width, height)
        followSession(client.state.value)
        return isSharing
    }

    fun stop() {
        val ending = capture ?: return
        capture = null
        signals.send(ending.announced.toList(), JSONObject().put("t", "stop").put("id", ending.id))
        ending.viewers.keys.toList().forEach { closeViewer(ending, it) }
        bestEffort { ending.capturer.stopCapture() }
        ending.capturer.dispose()
        ending.track.dispose()
        ending.source.dispose()
        ending.textureHelper.dispose()
        watchLimiter.clear()
        sharing.value = null
    }

    private fun handle(sender: Int, message: JSONObject) {
        val current = capture ?: return
        if (message.optString("id") != current.id) return
        when (message.optString("t")) {
            "watch" -> offer(current, sender, watchTag(message))
            "answer" -> answer(current, sender, message)
            "leave" -> {
                closeViewer(current, sender)
                publishViewers()
            }
            "ice" ->
                current.viewers[sender]?.let { viewer ->
                    readIceCandidates(message).forEach { candidate ->
                        if (viewer.answered) viewer.connection.addIceCandidate(candidate)
                        else if (viewer.waitingCandidates.size < MAXIMUM_CANDIDATES)
                            viewer.waitingCandidates.add(candidate)
                    }
                }
        }
    }

    private fun followSession(state: SessionState) {
        val current = capture ?: return
        if (state.connected && state.media != MediaState.Restoring && !current.inOrigin(state)) {
            problem.value = "Screen sharing stopped because you changed channels."
            return stop()
        }
        if (!state.mediaReady) {
            if (state.status == "disconnected") return stop()
            // Everyone saw us leave and dropped the share. Announce it again once reconnected.
            current.viewers.keys.toList().forEach { closeViewer(current, it) }
            current.announced.clear()
            return publishViewers()
        }
        watchLimiter.forgetAllExcept(state.users.keys)
        val members = state.users.keys.filterTo(mutableSetOf()) { current.isMember(state, it) }
        val departed = current.announced.filter { it !in members }
        if (departed.isNotEmpty()) {
            current.announced.removeAll(departed.toSet())
            signals.send(departed, JSONObject().put("t", "stop").put("id", current.id))
        }
        current.viewers.keys.filter { it !in members }.forEach { closeViewer(current, it) }
        val newcomers = members.filter { it !in current.announced }
        announce(current, newcomers)
        publishViewers()
    }

    private fun Capture.inOrigin(state: SessionState) =
        state.self?.channel == channel.id && state.channel?.goesBy(channel.name) == true

    private fun Capture.isMember(state: SessionState, session: Int) =
        session != state.me && state.users[session]?.channel == channel.id

    private fun Capture.canWatch(session: Int): Boolean {
        val state = client.state.value
        return state.mediaReady && inOrigin(state) && isMember(state, session)
    }

    private fun announce(current: Capture, recipients: List<Int>) {
        if (recipients.isEmpty()) return
        current.announced.addAll(recipients)
        val share = sharing.value ?: return
        signals.send(
            recipients,
            JSONObject()
                .put("t", "announce")
                .put("id", current.id)
                .put("kind", "screen")
                .put("title", share.title)
                .put("w", share.width)
                .put("h", share.height)
                .put("audio", false),
        )
    }

    private fun offer(current: Capture, viewerSession: Int, tag: Long?) {
        if (!current.canWatch(viewerSession)) return
        if (!watchLimiter.allow(viewerSession)) return
        current.announced.add(viewerSession)
        closeViewer(current, viewerSession)
        lateinit var viewer: ViewerConnection
        val connection =
            runtime.factory.createPeerConnection(
                runtime.configuration(store.settings.value),
                observer(viewerSession) { viewer },
            ) ?: return
        viewer = ViewerConnection(connection, tag)
        current.viewers[viewerSession] = viewer
        val transceiver =
            connection.addTransceiver(
                current.track,
                RtpTransceiver.RtpTransceiverInit(
                    RtpTransceiver.RtpTransceiverDirection.SEND_ONLY,
                    listOf(current.streamId),
                ),
            )
        limitEncoding(transceiver)
        fun isCurrent() = capture === current && current.viewers[viewerSession] === viewer
        scope.launch {
            val offer = createOffer(connection)
            if (offer == null || !isCurrent()) return@launch closeIfCurrent(current, viewerSession, viewer)
            if (!setLocalDescription(connection, offer) || !isCurrent())
                return@launch closeIfCurrent(current, viewerSession, viewer)
            withTimeoutOrNull(GATHERING_DEADLINE_MILLISECONDS) { viewer.gatheringComplete.await() }
            if (!isCurrent() || !current.canWatch(viewerSession)) return@launch
            val description = connection.localDescription?.description ?: offer.description
            viewer.descriptionSent = true
            signals.send(
                listOf(viewerSession),
                JSONObject()
                    .put("t", "offer")
                    .put("id", current.id)
                    .put("sdp", description)
                    .withWatchTag(tag),
                offerKey(current, viewerSession),
            )
        }
    }

    private fun closeIfCurrent(current: Capture, viewerSession: Int, viewer: ViewerConnection) {
        if (current.viewers[viewerSession] === viewer) closeViewer(current, viewerSession)
    }

    private fun answer(current: Capture, viewerSession: Int, message: JSONObject) {
        val viewer = current.viewers[viewerSession] ?: return
        if (isForAnotherWatch(message, viewer.tag)) return
        val sdp = message.optString("sdp")
        if (sdp.isBlank() || viewer.answered) return
        viewer.connection.setRemoteDescription(
            object : SdpObserver {
                override fun onSetSuccess() {
                    scope.launch {
                        if (current.viewers[viewerSession] !== viewer) return@launch
                        viewer.answered = true
                        viewer.waitingCandidates.forEach(viewer.connection::addIceCandidate)
                        viewer.waitingCandidates.clear()
                    }
                }

                override fun onSetFailure(error: String) {
                    scope.launch { problem.value = "A viewer's answer was rejected: $error" }
                }

                override fun onCreateSuccess(description: SessionDescription) {}

                override fun onCreateFailure(error: String) {}
            },
            SessionDescription(SessionDescription.Type.ANSWER, sdp),
        )
    }

    private fun limitEncoding(transceiver: RtpTransceiver) {
        bestEffort {
            val sender = transceiver.sender
            val parameters = sender.parameters
            parameters.encodings.firstOrNull()?.let { encoding ->
                encoding.maxBitrateBps = MAXIMUM_BITRATE
                encoding.maxFramerate = PROJECTION_FRAMES_PER_SECOND
            }
            sender.parameters = parameters
        }
    }

    private fun observer(viewerSession: Int, viewer: () -> ViewerConnection) =
        object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState) {}

            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {}

            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                scope.launch {
                    val current = capture ?: return@launch
                    val connection = viewer()
                    if (current.viewers[viewerSession] !== connection) return@launch
                    connection.connected = state == PeerConnection.PeerConnectionState.CONNECTED
                    if (
                        state == PeerConnection.PeerConnectionState.FAILED ||
                            state == PeerConnection.PeerConnectionState.CLOSED
                    )
                        closeViewer(current, viewerSession)
                    publishViewers()
                }
            }

            override fun onIceConnectionReceivingChange(receiving: Boolean) {}

            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
                if (state == PeerConnection.IceGatheringState.COMPLETE)
                    scope.launch { viewer().gatheringComplete.complete(Unit) }
            }

            override fun onIceCandidate(candidate: IceCandidate) {
                scope.launch { trickle(viewerSession, viewer(), candidate) }
            }

            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}

            override fun onAddStream(stream: MediaStream) {}

            override fun onRemoveStream(stream: MediaStream) {}

            override fun onDataChannel(channel: DataChannel) {}

            override fun onRenegotiationNeeded() {}

            override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) {}
        }

    private fun trickle(viewerSession: Int, viewer: ViewerConnection, candidate: IceCandidate) {
        val current = capture ?: return
        if (!viewer.descriptionSent || current.viewers[viewerSession] !== viewer) return
        viewer.lateCandidates.add(candidate)
        if (viewer.trickle?.isActive == true) return
        viewer.trickle =
            scope.launch {
                delay(TRICKLE_BATCH_MILLISECONDS)
                if (current.viewers[viewerSession] !== viewer) return@launch
                val batch = viewer.lateCandidates.toTypedArray()
                viewer.lateCandidates.clear()
                signals.send(
                    listOf(viewerSession),
                    JSONObject()
                        .put("t", "ice")
                        .put("id", current.id)
                        .put("c", candidateList(*batch)),
                )
            }
    }

    private fun offerKey(current: Capture, viewerSession: Int) =
        "offer:$viewerSession:${current.id}"

    private fun closeViewer(current: Capture, viewerSession: Int) {
        val viewer = current.viewers.remove(viewerSession) ?: return
        // An offer still waiting for this connection must not answer a later watch.
        signals.drop(offerKey(current, viewerSession))
        viewer.trickle?.cancel()
        viewer.connection.close()
        viewer.connection.dispose()
    }

    private fun publishViewers() {
        val current = capture ?: return
        val watching = current.viewers.values.count { it.connected }
        sharing.value = sharing.value?.copy(viewers = watching)
    }

    private suspend fun createOffer(connection: PeerConnection): SessionDescription? =
        suspendCancellableCoroutine { continuation ->
            connection.createOffer(
                object : SdpObserver {
                    override fun onCreateSuccess(description: SessionDescription) {
                        if (continuation.isActive) continuation.resume(description)
                    }

                    override fun onCreateFailure(error: String) {
                        if (continuation.isActive) continuation.resume(null)
                    }

                    override fun onSetSuccess() {}

                    override fun onSetFailure(error: String) {}
                },
                MediaConstraints(),
            )
        }

    private suspend fun setLocalDescription(
        connection: PeerConnection,
        description: SessionDescription,
    ): Boolean = suspendCancellableCoroutine { continuation ->
        connection.setLocalDescription(
            object : SdpObserver {
                override fun onSetSuccess() {
                    if (continuation.isActive) continuation.resume(true)
                }

                override fun onSetFailure(error: String) {
                    if (continuation.isActive) continuation.resume(false)
                }

                override fun onCreateSuccess(description: SessionDescription) {}

                override fun onCreateFailure(error: String) {}
            },
            description,
        )
    }

    companion object {
        const val TITLE = "Phone screen"
        const val SHARE_ID_LENGTH = 8
        const val PROJECTION_FRAMES_PER_SECOND = 30
        const val MAXIMUM_BITRATE = 2_500_000
        const val LONGEST_EDGE = 1280
        const val GATHERING_DEADLINE_MILLISECONDS = 2500L

        fun captureSize(displayWidth: Int, displayHeight: Int): Pair<Int, Int> {
            val longest = maxOf(displayWidth, displayHeight, 1)
            val limit = minOf(longest, LONGEST_EDGE)
            fun even(value: Int) = (value / 2 * 2).coerceAtLeast(2)
            return even(displayWidth * limit / longest) to even(displayHeight * limit / longest)
        }
    }
}
