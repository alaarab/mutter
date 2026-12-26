package com.alaarab.mutter.sharing

import com.alaarab.mutter.data.AppStore
import com.alaarab.mutter.data.SessionState
import com.alaarab.mutter.protocol.MumbleConnection
import kotlin.random.Random
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONObject
import org.webrtc.*

private const val OFFER_TIMEOUT_MILLISECONDS = 25_000L
private const val WATCH_JITTER_MARGIN_MILLISECONDS = 250L

data class ActiveShare(
    val id: String,
    val sender: Int,
    val title: String,
    val camera: Boolean,
) {
    fun screenOwner(state: SessionState) = if (camera) null else state.users[sender]?.name
}

class ShareViewer(
    private val runtime: WebRtcRuntime,
    private val store: AppStore,
    private val client: MumbleConnection,
    private val signals: SignalChannel,
) {
    val shares = MutableStateFlow<List<ActiveShare>>(emptyList())
    val watching = MutableStateFlow<ActiveShare?>(null)
    val video = MutableStateFlow<VideoTrack?>(null)
    val status = MutableStateFlow("Connecting…")
    val canRetry = MutableStateFlow(false)
    val egl: EglBase
        get() = runtime.egl

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var peer: PeerConnection? = null
    private val watchLimiter = WatchLimiter()
    private var request: Job? = null
    private var tag: Long? = null
    private var ready = false
    private val pendingIce = mutableListOf<IceCandidate>()
    private val foundIce = mutableListOf<IceCandidate>()
    private var trickle: Job? = null

    init {
        signals.listen(::handle)
        scope.launch {
            client.state.collect { state ->
                if (!state.connected) return@collect
                watchLimiter.forgetAllExcept(state.users.keys)
                shares.update { list -> list.filter { isInMyChannel(state, it.sender) } }
                if (watching.value?.let { isInMyChannel(state, it.sender) } == false) stop()
            }
        }
    }

    private fun handle(sender: Int, message: JSONObject) {
        val id = message.optString("id")
        when (message.optString("t")) {
            "announce" ->
                if (isInMyChannel(client.state.value, sender)) {
                    val name = client.state.value.users[sender]?.name
                    val camera = message.optString("kind") == "camera"
                    val title =
                        if (camera) "${name ?: "Someone"}'s camera"
                        else message.optString("title").ifBlank { "Screen" }
                    val share = ActiveShare(id, sender, title.take(512), camera)
                    shares.update {
                        val others = it.filterNot { old -> old.id == id && old.sender == sender }
                        if (others.size < 256) others + share else it
                    }
                }
            "stop" -> {
                shares.update {
                    it.filterNot { share -> share.id == id && share.sender == sender }
                }
                if (watching.value?.let { it.id == id && it.sender == sender } == true) stop()
            }
            "offer" ->
                if (
                    tag != null &&
                        watching.value?.let { it.id == id && it.sender == sender } == true &&
                        !isForAnotherWatch(message, tag)
                ) {
                    request?.cancel()
                    accept(message.optString("sdp"), watchTag(message))
                }
            "ice" ->
                if (watching.value?.let { it.id == id && it.sender == sender } == true)
                    readIceCandidates(message).forEach { candidate ->
                        if (ready) peer?.addIceCandidate(candidate)
                        else if (pendingIce.size < MAXIMUM_CANDIDATES) pendingIce.add(candidate)
                    }
        }
    }

    private fun canWatch(share: ActiveShare): Boolean {
        val state = client.state.value
        return state.mediaReady && isInMyChannel(state, share.sender)
    }

    fun watch(share: ActiveShare) {
        if (!canWatch(share)) return
        stop()
        watching.value = share
        request =
            scope.launch {
                val wait = watchLimiter.delayMillis(share.sender)
                if (wait > 0) {
                    status.value = "Waiting to try again…"
                    delay(wait + WATCH_JITTER_MARGIN_MILLISECONDS)
                    if (!canWatch(share)) return@launch stop()
                }
                if (!watchLimiter.allow(share.sender)) return@launch stop()
                status.value = "Connecting…"
                tag = Random.nextInt(Int.MAX_VALUE).toLong()
                send("watch", JSONObject().withWatchTag(tag))
                delay(OFFER_TIMEOUT_MILLISECONDS)
                leave()
                status.value = "No response from the sharer."
                canRetry.value = true
            }
    }

    private fun leave() {
        if (tag == null) return
        signals.drop("watch")
        send("leave")
        tag = null
    }

    fun stop() {
        request?.cancel()
        canRetry.value = false
        leave()
        closePeer()
        pendingIce.clear()
        watching.value = null
    }

    fun reset() {
        stop()
        watchLimiter.clear()
        shares.value = emptyList()
        signals.clear()
    }

    /** A share is an offer to the people in one channel, until either side leaves it. */
    private fun isInMyChannel(state: SessionState, sender: Int): Boolean {
        val me = state.self ?: return false
        return state.users[sender]?.channel == me.channel
    }

    private fun closePeer() {
        peer?.close()
        peer?.dispose()
        peer = null
        video.value = null
        ready = false
        trickle?.cancel()
        trickle = null
        foundIce.clear()
    }

    /** Sends the candidates found within a moment together: each message uses up send allowance. */
    private fun trickle(candidate: IceCandidate) {
        foundIce.add(candidate)
        if (trickle?.isActive == true) return
        trickle =
            scope.launch {
                delay(TRICKLE_BATCH_MILLISECONDS)
                val batch = candidateList(*foundIce.toTypedArray())
                foundIce.clear()
                send("ice", JSONObject().put("c", batch))
            }
    }

    private fun send(type: String, fields: JSONObject = JSONObject()) {
        val share = watching.value ?: return
        signals.send(
            listOf(share.sender),
            fields.put("t", type).put("id", share.id),
            when (type) {
                "watch" -> "watch"
                "answer" -> "answer:${share.sender}:${share.id}"
                else -> null
            },
        )
    }

    private fun accept(sdp: String, offerTag: Long?) {
        closePeer()
        lateinit var connection: PeerConnection
        val observer =
            object : PeerConnection.Observer {
                override fun onSignalingChange(state: PeerConnection.SignalingState) {}

                override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
                    status.value = state.name.lowercase().replaceFirstChar { it.uppercase() }
                }

                override fun onIceConnectionReceivingChange(receiving: Boolean) {}

                override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {}

                override fun onIceCandidate(candidate: IceCandidate) {
                    scope.launch { if (peer === connection) trickle(candidate) }
                }

                override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}

                override fun onAddStream(stream: MediaStream) {
                    stream.videoTracks.firstOrNull()?.let { video.value = it }
                    stream.audioTracks.forEach { it.setEnabled(false) }
                }

                override fun onRemoveStream(stream: MediaStream) {}

                override fun onDataChannel(channel: DataChannel) {}

                override fun onRenegotiationNeeded() {}

                override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) {
                    (receiver.track() as? VideoTrack)?.let { video.value = it }
                    (receiver.track() as? AudioTrack)?.setEnabled(false)
                }
            }
        connection =
            runtime.factory.createPeerConnection(
                runtime.configuration(store.settings.value),
                observer,
            ) ?: return run { status.value = "Could not start the viewer" }
        peer = connection
        connection.setRemoteDescription(
            sdpObserver(
                onSet = {
                    if (peer !== connection) return@sdpObserver
                    ready = true
                    pendingIce.forEach(connection::addIceCandidate)
                    pendingIce.clear()
                    connection.createAnswer(
                        sdpObserver(
                            onCreate = { answer ->
                                if (peer !== connection) return@sdpObserver
                                connection.setLocalDescription(
                                    sdpObserver(
                                        onSet = {
                                            scope.launch {
                                                if (peer === connection)
                                                    send(
                                                        "answer",
                                                        JSONObject()
                                                            .put("sdp", answer.description)
                                                            .withWatchTag(offerTag),
                                                    )
                                            }
                                        }
                                    ),
                                    answer,
                                )
                            }
                        ),
                        MediaConstraints(),
                    )
                }
            ),
            SessionDescription(SessionDescription.Type.OFFER, sdp),
        )
    }

    private fun sdpObserver(onSet: () -> Unit = {}, onCreate: (SessionDescription) -> Unit = {}) =
        object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription) {
                scope.launch { onCreate(sdp) }
            }

            override fun onSetSuccess() {
                scope.launch { onSet() }
            }

            override fun onCreateFailure(error: String) {
                status.value = error
            }

            override fun onSetFailure(error: String) {
                status.value = error
            }
        }
}
