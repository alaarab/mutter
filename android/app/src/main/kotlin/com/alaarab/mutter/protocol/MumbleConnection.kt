package com.alaarab.mutter.protocol

import com.alaarab.mutter.bestEffort
import com.alaarab.mutter.data.*
import com.alaarab.mutter.monotonicMillis
import java.io.DataInputStream
import java.io.IOException
import java.io.OutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update

/** 2, 4, 8, 16 and then every 30 seconds, for as long as it takes. */
internal fun reconnectDelay(attempt: Int): Long =
    (1000L shl attempt.coerceIn(0, 5)).coerceAtMost(30000)

private const val REJECT_USERNAME_IN_USE = 5
private const val REJECT_SERVER_FULL = 6

internal fun canReconnect(synced: Boolean, rejection: Int?) =
    synced && (rejection == null || rejection == REJECT_USERNAME_IN_USE || rejection == REJECT_SERVER_FULL)

class MumbleConnection(private val store: AppStore, private val identities: Identities) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val controlSends = Dispatchers.IO.limitedParallelism(1)
    private val mutableState = MutableStateFlow(SessionState())
    val state = mutableState.asStateFlow()
    @Volatile private var active: Link? = null
    private val stateLock = Any()
    private var connectionJob: Job? = null
    @Volatile private var trust: CompletableDeferred<Boolean>? = null
    @Volatile private var desiredDeaf = store.settings.value.selfDeaf
    @Volatile private var desiredMute = store.settings.value.selfMute || desiredDeaf
    @Volatile private var selfFlagsSend: Job? = null
    private var flagsWrite: Job? = null
    private val mutableFlagsUnsaved = MutableStateFlow(false)
    val flagsUnsaved = mutableFlagsUnsaved.asStateFlow()
    @Volatile internal var whisperHold = WhisperHold()
    @Volatile internal var captureOpening = Any()
    private val arrivals = AtomicLong(kotlin.random.Random.nextLong())
    private val networks = MutableStateFlow(0)
    private val lastVoiceAt = ConcurrentHashMap<Int, Long>()
    @Volatile
    var generation = 0L
        private set
    var onVoice: (VoicePacket) -> Unit = {}
    var onPlugin: (Int, String, ByteArray) -> Unit = { _, _, _ -> }
    var onMessage: (ChatMessage) -> Unit = {}
    /** With the reason, when the call ended by itself. Not when it was hung up. */
    var onEnded: (String) -> Unit = {}

    fun retryStorage() {
        scope.launch {
            synchronized(stateLock) {
                if (!store.readOnly || !store.retryLoad()) return@launch
                desiredDeaf = store.settings.value.selfDeaf
                desiredMute = store.settings.value.selfMute || desiredDeaf
            }
        }
    }

    fun connect(server: Server) {
        synchronized(stateLock) {
            stopConnection()
            whisperHold = WhisperHold()
            generation++
            val previous = state.value
            val last = previous.server
            val retry =
                last != null && last.sameEndpoint(server) && last.username == server.username &&
                    last.identity == server.identity
            mutableState.value =
                SessionState(
                    status = "connecting",
                    server = server,
                    media = if (retry) previous.media else MediaState.Ready,
                    restoring = if (retry) previous.restoring else null,
                )
            connectionJob = scope.launch { keepConnected(server) }
        }
    }

    /** The phone is on a network again: try now, and soon after that, whatever the delay was. */
    fun networkReturned() {
        networks.update { it + 1 }
    }

    private suspend fun keepConnected(server: Server) = coroutineScope {
        var target = server
        var synced = false
        var attempt = 0
        var usernameInUseRetries = 0
        var usernameOverride: String? = null
        while (isActive) {
            var network = networks.value
            val link = Link()
            synchronized(stateLock) {
                if (!isActive) return@coroutineScope
                active = link
            }
            // Editing a bookmark must never move an ongoing call or replace its login.
            val current = target.withCurrentPin(store.servers.value)
            try {
                open(link, current, usernameOverride ?: current.username)
                synced = true
                attempt = 0
                usernameInUseRetries = 0
                usernameOverride = null
            } catch (accepted: CertificateAccepted) {
                target = current.copy(fingerprint = accepted.fingerprint)
                link.close()
                if (!isActive || active !== link) return@coroutineScope
                continue
            } catch (error: Exception) {
                if (!isActive || active !== link) return@coroutineScope
                if (link.synced) {
                    synced = true
                    attempt = 0
                    usernameInUseRetries = 0
                    usernameOverride = null
                }
                // A server that just hangs up gives an EOFException, which has no message.
                val reason = error.message ?: "The connection was closed."
                note(reason)
                val rejection = (error as? Rejected)?.type
                if (rejection == REJECT_USERNAME_IN_USE && synced) {
                    usernameInUseRetries++
                    if (usernameInUseRetries >= USERNAME_RETRIES_BEFORE_RENAME)
                        usernameOverride = "${current.username}$usernameInUseRetries"
                }
                if (
                    !canReconnect(synced, rejection) ||
                        error is MissingIdentity ||
                        error is UntrustedCertificate
                ) {
                    stopAfterFailure(link, reason)
                    return@coroutineScope
                }
            } catch (exhausted: OutOfMemoryError) {
                if (active !== link) return@coroutineScope
                stopAfterFailure(link, "The server sent more data than Mutter can hold.")
                return@coroutineScope
            } finally {
                link.close()
                markLostTexts(link)
            }
            if (!isActive) break
            // One that came up during the call has nothing to do with this drop.
            if (++attempt == 1) network = networks.value
            publish(link) {
                it.copy(
                    status = "reconnecting",
                    reconnectAttempt = attempt,
                    udp = false,
                    certificate = null,
                )
            }
            val returned =
                withTimeoutOrNull(reconnectDelay(attempt)) { networks.first { it != network } }
            if (returned != null) attempt = 1
        }
    }

    private fun stopAfterFailure(link: Link, message: String) {
        synchronized(stateLock) {
            if (active !== link) return
            link.close()
            active = null
            onEnded(message)
            mutableState.update {
                val ended =
                    it.copy(status = "disconnected", error = message, certificate = null, udp = false)
                if (it.media != MediaState.Ready || it.me == null) ended
                else if (it.channel == null) ended.copy(media = MediaState.Paused)
                else ended.copy(media = MediaState.Restoring, restoring = it.channel)
            }
        }
    }

    fun disconnect(onlyGeneration: Long? = null) {
        synchronized(stateLock) {
            if (onlyGeneration != null && onlyGeneration != generation) return
            stopConnection()
            mutableState.update { it.copy(status = "disconnected", udp = false, certificate = null) }
        }
    }

    private fun stopConnection() {
        connectionJob?.cancel()
        connectionJob = null
        trust?.cancel()
        trust = null
        val link = active
        active = null
        link?.close()
        lastVoiceAt.clear()
    }

    private fun publish(link: Link, transform: (SessionState) -> SessionState): Boolean =
        synchronized(stateLock) {
            if (active !== link) return@synchronized false
            mutableState.update(transform)
            true
        }

    private fun updateRoster(link: Link, transform: (SessionState) -> SessionState) {
        synchronized(stateLock) {
            if (active !== link) return
            if (link.synced) {
                mutableState.update(transform)
            } else {
                link.roster = transform(link.roster)
            }
        }
    }

    private fun CoroutineScope.ensureCurrent(link: Link) {
        ensureActive()
        if (active !== link) throw CancellationException("The connection was replaced")
    }

    fun answerTrust(accepted: Boolean) {
        trust?.complete(accepted)
    }

    fun dismissError() {
        mutableState.update { it.copy(error = null, userStats = null) }
    }

    fun localUser(session: Int, volume: Float? = null, mute: Boolean? = null, subject: User? = null) {
        mutableState.update { s ->
            if (subject != null && s.currentUser(subject) == null) return@update s
            val user = s.users[session] ?: return@update s
            val choice = LocalChoice(mute ?: user.localMute, volume ?: user.volume)
            s.copy(
                users = s.users + (session to user.with(choice)),
                localChoices = s.localChoices + (user.name to choice),
            )
        }
    }

    fun action(type: Int, message: Proto, subject: User? = null): Boolean {
        val link = active ?: return false
        if (!state.value.connected || (type == 26 && !state.value.mediaReady)) return false
        if (type == 9) link.pace.spend()
        scope.launch(controlSends) {
            if (subject != null && (active !== link || state.value.currentUser(subject) == null))
                return@launch
            runCatching { link.send(type, message.build()) }.onFailure { link.close() }
        }
        return true
    }

    fun join(channel: Int) {
        state.value.me?.let { action(9, Proto().number(1, it).number(5, channel)) }
        action(20, Proto().number(1, channel))
    }

    fun resumeMedia(channel: Channel) {
        mutableState.update {
            if (it.connected && it.media == MediaState.Paused && it.channel === channel)
                it.copy(media = MediaState.Ready)
            else it
        }
    }

    fun mute(muted: Boolean) {
        desiredMute = muted
        if (!muted) desiredDeaf = false
        updateSelfFlags()
        rememberSelfFlags()
        sendSelfFlags()
    }

    fun deafen(deaf: Boolean) {
        desiredDeaf = deaf
        if (deaf) desiredMute = true
        updateSelfFlags()
        rememberSelfFlags()
        sendSelfFlags()
    }

    /**
     * Until the server has answered with the change. Someone who unmutes and stays muted there
     * talks to nobody.
     */
    private fun sendSelfFlags() {
        selfFlagsSend?.cancel()
        val link = active ?: return
        selfFlagsSend =
            scope.launch {
                repeat(SELF_FLAGS_TRIES) {
                    while (link.pace.left == 0) delay(ServerPace.MILLIS)
                    val me = state.value.me ?: return@launch
                    if (active !== link) return@launch
                    action(9, Proto().number(1, me).bool(9, desiredMute).bool(10, desiredDeaf))
                    delay(SELF_FLAGS_CHECK_MILLIS)
                    if (link.isSelfMuted == desiredMute && link.isSelfDeaf == desiredDeaf)
                        return@launch
                }
            }
    }

    fun retrySavingFlags() {
        if (flagsUnsaved.value) rememberSelfFlags()
    }

    @Synchronized
    private fun rememberSelfFlags() {
        flagsWrite?.cancel()
        flagsWrite = scope.launch {
            for (attempt in 0..5) {
                if (attempt > 0) delay(1000L shl (attempt - 1))
                val saved = try {
                    store.updateSettings { it.copy(selfMute = desiredMute, selfDeaf = desiredDeaf) }
                    true
                } catch (_: Exception) {
                    false
                }
                ensureActive()
                mutableFlagsUnsaved.value = !saved
                if (saved) return@launch
            }
        }
    }

    private fun updateSelfFlags() {
        if (state.value.self?.selfMute == true && !desiredMute) captureOpening = Any()
        mutableState.update { state ->
            state.self?.let { user ->
                state.copy(
                    users =
                        state.users +
                            (user.session to
                                user.copy(selfMute = desiredMute, selfDeaf = desiredDeaf))
                )
            } ?: state
        }
    }

    fun markMessagesRead() {
        mutableState.update { it.copy(unread = 0) }
    }

    fun listen(channel: Int, enabled: Boolean) {
        state.value.me?.let {
            action(9, Proto().number(1, it).number(if (enabled) 21 else 22, channel))
        }
    }

    fun whisper(target: WhisperTarget) {
        val current = state.value
        val selected =
            if (target.people.isEmpty()) target
            else target.copy(
                people = emptySet(),
                recipients = target.people.mapNotNull { current.someone(it)?.recipient }.toSet(),
            )
        whisperHold = whisperHold.select(selected)
    }

    internal val textAvailable
        get() = active?.pace?.textAvailable == true

    /** A draft supplies the channel and server shown in the composer. */
    fun sendText(
        html: String,
        direct: Recipient? = null,
        channel: Int? = null,
        name: String? = null,
        server: Server? = state.value.server,
    ): String? = post(html, direct, channel ?: state.value.self?.channel ?: 0, name, server)

    /** Sends a lost message again, as a new one to the same person or channel. */
    fun retry(message: ChatMessage): String? {
        // A second tap can come before the message has left the screen.
        if (state.value.messages.none { it.id == message.id }) return null
        val channel = message.channel ?: 0
        val isStillThere = state.value.channels[channel]?.goesBy(message.channelName) == true
        if (message.direct != null && message.destination == null) return "Choose the recipient again."
        if (message.destination == null && !isStillThere) return "That channel is gone."
        return post(message.html, message.destination, channel, message.channelName, state.value.server, message)
    }

    private fun post(
        html: String,
        direct: Recipient?,
        channel: Int,
        channelName: String?,
        server: Server?,
        insteadOf: ChatMessage? = null,
    ): String? {
        val link = active
        val current = state.value
        if (link == null || !current.connected) return "Not connected. The message was not sent."
        if (server != current.server) return "Server changed. The message was not sent."
        if (direct == null && channelName != null && current.channels[channel]?.goesBy(channelName) != true)
            return "That channel is gone. Choose another channel."
        val message = current.outgoingMessage(html, direct, channel)
        if (message == null) {
            return if (direct != null && current.someone(direct.name) == null) "Recipient left"
            else "Choose the recipient again."
        }
        val person = current.users[message.direct]
        // The last one is kept for a mute change.
        if (!link.pace.spend(keeping = 1))
            return "The server takes about one message a second. Try again in a moment."
        val text = Proto().text(5, html)
        if (message.direct != null) text.number(2, message.direct) else text.number(3, channel)
        link.unconfirmed[message.id] = Long.MAX_VALUE
        if (!addMessage(link, message, insteadOf?.id)) {
            link.unconfirmed.remove(message.id)
            return "Connection changed. The message was not sent."
        }
        scope.launch(controlSends) {
            if ((person != null && state.value.currentUser(person) == null) ||
                (person == null && state.value.channels[channel]?.goesBy(message.channelName) != true)) {
                link.unconfirmed.remove(message.id)
                mutableState.update { state ->
                    state.copy(messages = state.messages.map {
                        if (it.id == message.id) it.copy(isLost = true) else it
                    })
                }
                return@launch
            }
            runCatching { link.sendText(message.id, text.build()) }
                .onFailure {
                    link.close()
                    markLostTexts(link)
                }
        }
        return null
    }

    /** For a closed [link]: what the server has not confirmed may never have reached it. */
    private fun markLostTexts(link: Link) {
        val lost = link.unconfirmed.keys.toSet()
        if (lost.isEmpty()) return
        mutableState.update { current ->
            current.copy(
                messages =
                    current.messages.map { if (it.id in lost) it.copy(isLost = true) else it }
            )
        }
    }

    fun sendPlugin(receivers: List<Int>, data: ByteArray) {
        if (receivers.isEmpty()) return
        action(
            26,
            Proto()
                .apply { receivers.forEach { number(2, it) } }
                .bytes(3, data)
                .text(4, "mutter/rtc"),
        )
    }

    fun sendAudio(
        opus: ByteArray,
        end: Boolean = false,
        target: Int = 0,
        whisper: WhisperTarget? = null,
        origin: User? = state.value.self,
    ) {
        val link = active ?: return
        val current = state.value
        if (whisperHold.blocked || !current.canSendAudio(origin, end)) return
        val packet = VoiceWire.audio(opus, link.sequence.getAndAdd(2), end, target, link.modern)
        if (target == 1) {
            if (whisper == null) return
            runCatching { link.whispers.send(current, whisper, packet) }.onFailure { link.close() }
            return
        }
        if (current.udp && link.crypt.valid) {
            if (runCatching { link.sendUdp(packet) }.isSuccess) return
            publish(link) { it.copy(udp = false) }
        }
        runCatching { link.send(1, packet) }.onFailure { link.close() }
    }

    fun note(message: String) {
        mutableState.update { it.copy(log = (it.log + message.take(1000)).takeLast(300)) }
    }

    @android.annotation.SuppressLint("CustomX509TrustManager")
    private suspend fun open(link: Link, server: Server, username: String) = coroutineScope {
        publish(link) {
            it.copy(
                status = if (it.reconnectAttempt > 0) "reconnecting" else "connecting",
                certificate = null,
            )
        }
        lastVoiceAt.clear()
        val presented =
            object : X509TrustManager {
                override fun getAcceptedIssuers() = emptyArray<X509Certificate>()

                override fun checkClientTrusted(chain: Array<X509Certificate>, type: String) = Unit

                override fun checkServerTrusted(chain: Array<X509Certificate>, type: String) {
                    require(chain.isNotEmpty())
                    link.chain = chain
                    link.authType = type
                }
            }
        val keyManagers =
            try {
                identities.keyManagers(server.identity)
            } catch (unreadable: GeneralSecurityException) {
                // A failed decryption has no message of its own.
                throw IOException(
                    "This certificate can't be opened. Choose another identity in server settings.",
                    unreadable,
                )
            }
        ensureCurrent(link)
        val ssl =
            SSLContext.getInstance("TLS").apply {
                init(keyManagers, arrayOf(presented), SecureRandom())
            }
        val raw =
            dial(InetAddress.getAllByName(server.host), server.port, 10000) {
                ensureCurrent(link)
                link.attach(it)
            }
        raw.tcpNoDelay = true
        raw.soTimeout = 15000
        val socket =
            ssl.socketFactory.createSocket(raw, server.host, server.port, true) as SSLSocket
        link.attach(socket)
        socket.enabledProtocols =
            socket.supportedProtocols.filter { it == "TLSv1.3" || it == "TLSv1.2" }.toTypedArray()
        socket.startHandshake()
        ensureCurrent(link)
        val chain = link.chain ?: error("Server did not provide a certificate")
        val cert = chain[0]
        val fingerprint = Identities.fingerprint(cert)
        val knownFingerprints = trustedFingerprints(server, store.servers.value)
        val trustedByAuthority =
            isTrustedByAuthority(chain, link.authType.orEmpty(), server.host, socket.session)
        when (certificateDecision(fingerprint, trustedByAuthority, knownFingerprints)) {
            CertificateDecision.Pinned,
            CertificateDecision.TrustedByAuthority ->
                // Trusted with or without this note, so full storage must not end the call.
                if (fingerprint != server.fingerprint)
                    bestEffort { store.trustFingerprint(server, fingerprint) }
            CertificateDecision.FirstContact,
            CertificateDecision.Changed -> {
                link.close()
                val answer = CompletableDeferred<Boolean>()
                trust = answer
                publish(link) {
                    it.copy(
                        status = "certificate",
                        certificate =
                            CertificatePrompt(
                                fingerprint,
                                knownFingerprints.firstOrNull().orEmpty(),
                                cert.subjectX500Principal.name,
                                cert.notAfter.toString(),
                            ),
                    )
                }
                val accepted =
                    try {
                        withTimeoutOrNull(120000) { answer.await() } ?: false
                    } finally {
                        if (trust === answer) trust = null
                    }
                if (!accepted) throw UntrustedCertificate()
                ensureCurrent(link)
                store.trustFingerprint(server, fingerprint)
                throw CertificateAccepted(fingerprint)
            }
        }
        ensureCurrent(link)
        publish(link) { it.copy(status = "authenticating", certificate = null) }
        socket.soTimeout = 20000
        link.output = socket.outputStream
        val input = DataInputStream(socket.inputStream)
        link.send(
            0,
            Proto()
                .number(1, 0x10500)
                .text(2, "Mutter Android")
                .text(3, "Android")
                .text(4, android.os.Build.VERSION.RELEASE)
                .number(5, (1L shl 48) or (5L shl 32))
                .build(),
        )
        link.send(
            2,
            Proto()
                .text(1, username)
                .apply {
                    if (server.password.isNotEmpty()) text(2, server.password)
                    server.tokens.forEach { text(3, it) }
                }
                .bool(5, true)
                .number(6, 0)
                .build(),
        )
        val serverAddress = raw.inetAddress
        val udp = DatagramSocket().apply { soTimeout = 1000 }
        link.attach(udp, InetSocketAddress(serverAddress, server.port))
        val receiver =
            launch(Dispatchers.IO) {
                val buffer = ByteArray(MAX_DATAGRAM + 1)
                while (isActive && active === link && !udp.isClosed) {
                    try {
                        val packet = DatagramPacket(buffer, buffer.size)
                        udp.receive(packet)
                        if (!fromServer(packet, serverAddress, server.port)) continue
                        val plain = link.crypt.decrypt(buffer.copyOf(packet.length))
                        if (plain == null) {
                            if (link.crypt.needsResync()) link.send(15, byteArrayOf())
                            continue
                        }
                        link.lastUdp = monotonicMillis()
                        if (VoiceWire.isPing(plain, link.modern)) {
                            link.askedForTunnel = false
                            publish(link) { it.copy(udp = true) }
                        } else voice(link, plain)
                    } catch (_: java.net.SocketTimeoutException) {} catch (error: Exception) {
                        if (udp.isClosed || active !== link) break
                        publish(link) { it.copy(udp = false) }
                        delay(1000)
                    }
                }
            }
        val ping =
            launch(Dispatchers.IO) {
                while (isActive && active === link) {
                    delay(5000)
                    runCatching {
                        val now = monotonicMillis()
                        link.ping()
                        if (link.crypt.valid) {
                            val pinged =
                                runCatching {
                                        link.sendUdp(VoiceWire.ping(now * 1000, link.modern))
                                    }
                                    .isSuccess
                            if (!pinged || now - link.lastUdp > 10000) {
                                publish(link) { it.copy(udp = false) }
                                askForTunnel(link)
                            }
                        }
                    }
                        .onFailure { link.close() }
                }
            }
        val speech =
            launch(Dispatchers.Default) {
                while (isActive && active === link) {
                    delay(100)
                    expireSpeech(link, monotonicMillis() - SPEECH_TIMEOUT_MILLIS)
                }
            }
        try {
            while (isActive && active === link) {
                val frame = input.readFrame()
                if (active !== link) break
                if (frame.type == 1) voice(link, frame.payload)
                else receive(link, frame.type, Proto.parse(frame.payload))
            }
        } finally {
            receiver.cancel()
            ping.cancel()
            speech.cancel()
            link.close()
        }
    }

    private fun isTrustedByAuthority(
        chain: Array<X509Certificate>,
        authType: String,
        host: String,
        session: SSLSession,
    ): Boolean =
        runCatching {
                val platform =
                    TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
                        .apply { init(null as KeyStore?) }
                        .trustManagers
                        .filterIsInstance<X509TrustManager>()
                        .first()
                android.net.http.X509TrustManagerExtensions(platform)
                    .checkServerTrusted(chain, authType, host)
                HttpsURLConnection.getDefaultHostnameVerifier().verify(host, session)
            }
            .getOrDefault(false)

    private fun fromServer(packet: DatagramPacket, address: InetAddress, port: Int) =
        packet.address == address && packet.port == port && packet.length <= MAX_DATAGRAM

    private fun voice(link: Link, data: ByteArray) {
        if (!link.synced || active !== link) return
        val packet = VoiceWire.decode(data, link.modern) ?: return
        if (packet.session !in state.value.users) return
        if (packet.end) {
            lastVoiceAt.remove(packet.session)
            setSpeaking(link, setOf(packet.session), speaking = false)
        } else if (lastVoiceAt.put(packet.session, monotonicMillis()) == null) {
            setSpeaking(link, setOf(packet.session), speaking = true)
        }
        onVoice(packet)
    }

    private fun expireSpeech(link: Link, cutoff: Long) {
        val quiet = lastVoiceAt.filter { it.value < cutoff }
        if (quiet.isEmpty()) return
        quiet.forEach { (session, time) -> lastVoiceAt.remove(session, time) }
        setSpeaking(link, quiet.keys, speaking = false)
    }

    private fun setSpeaking(link: Link, sessions: Set<Int>, speaking: Boolean) {
        val talkingUntil = if (speaking) SPEAKING else 0L
        publish(link) { current ->
            val changed =
                sessions
                    .mapNotNull { current.users[it] }
                    .filter { it.talkingUntil != talkingUntil }
                    .associate { it.session to it.copy(talkingUntil = talkingUntil) }
            if (changed.isEmpty()) current else current.copy(users = current.users + changed)
        }
    }

    private fun addMessage(link: Link, message: ChatMessage, insteadOf: String? = null): Boolean {
        val appended = publish(link) {
            val others =
                if (insteadOf == null) it.messages
                else it.messages.filter { other -> other.id != insteadOf }
            it.copy(
                messages = SessionLimits.messagesWith(others, message),
                unread = it.unread + if (!message.own && message.sender != null) 1 else 0,
            )
        }
        if (appended) onMessage(message)
        return appended
    }

    private fun receive(link: Link, type: Int, f: Fields) {
        when (type) {
            0 -> {
                link.modern =
                    if (f.long(5) != 0L) f.long(5) >= ((1L shl 48) or (5L shl 32))
                    else f.long(1) >= 0x10500
                mutableState.update { it.copy(version = f.text(2)) }
            }
            3 ->
                if (f.has(1)) {
                    link.unconfirmed.values.removeIf { it <= f.long(1) }
                    mutableState.update {
                        it.copy(ping = (monotonicMillis() - f.long(1) / 1000).coerceIn(0, 60000))
                    }
                }
            4 -> throw Rejected(f.int(1), rejectionText(f.int(1), f.text(2)).take(2000))
            5 -> {
                val session = f.int(1)
                val freshRoster = link.roster
                val welcome = SessionLimits.messageHtml(f.text(3))
                publish(link) {
                    link.synced = true
                    val users = freshRoster.users.withChoices(it.localChoices)
                    val user = users[session]
                    it.copy(
                        status = "connected",
                        me = session,
                        channels = freshRoster.channels.rememberingNames(it.channels),
                        permissions = f.long(4),
                        maxBandwidth = f.int(2),
                        welcome = welcome,
                        reconnectAttempt = 0,
                        error = null,
                        users =
                            if (user == null) users
                            else
                                users +
                                    (session to
                                        user.copy(selfMute = desiredMute, selfDeaf = desiredDeaf)),
                    ).restoreMedia(it)
                }
                link.roster = SessionState()
                if (desiredMute || desiredDeaf) {
                    link.pace.spend()
                    link.send(
                        9,
                        Proto()
                            .number(1, session)
                            .bool(9, desiredMute)
                            .bool(10, desiredDeaf)
                            .build(),
                    )
                }
                state.value.returnRequest()?.let { request ->
                    link.pace.spend()
                    link.send(9, request.build())
                    scope.launch {
                        delay(10000)
                        publish(link) { if (it.connected) it.pauseReturn() else it }
                    }
                }
                state.value.server?.let { server ->
                    bestEffort { store.markUsed(server) }
                }
                if (welcome.isNotBlank()) addMessage(link, ChatMessage(name = "Server", html = welcome))
                link.send(20, Proto().number(1, 0).build())
                requestMissingText(link)
            }
            6 -> updateRoster(link) { it.copy(channels = it.channels - f.int(1)) }
            7 -> {
                val id = f.int(1)
                updateRoster(link) { s ->
                    if (id !in s.channels && s.channels.size >= SessionLimits.CHANNELS) s
                    else {
                        val old = s.channels[id] ?: Channel(id)
                        s.copy(channels = s.channels + (id to old.updatedBy(f)))
                    }
                }
                if (descriptionIsMissing(f)) {
                    link.missingDescriptions.add(id)
                    requestMissingText(link)
                }
            }
            8 -> {
                if (link.synced && f.int(1) == state.value.me)
                    throw UntrustedCertificate(
                        f.text(3).ifBlank { "You were removed from the server." }.take(2000)
                    )
                lastVoiceAt.remove(f.int(1))
                updateRoster(link) { it.copy(users = it.users - f.int(1)) }
            }
            9 -> {
                val session = f.int(1)
                val isMe = link.synced && session == state.value.me
                if (isMe && f.has(9)) link.isSelfMuted = f.bool(9)
                if (isMe && f.has(10)) link.isSelfDeaf = f.bool(10)
                updateRoster(link) { s ->
                    if (session !in s.users && s.users.size >= SessionLimits.USERS) s
                    else {
                        val old = s.users[session]
                        val told = (old ?: User(session, arrival = arrivals.incrementAndGet())).updatedBy(f)
                        // The answer to an earlier tap must not open the microphone again.
                        val user =
                            if (isMe) told.copy(selfMute = desiredMute, selfDeaf = desiredDeaf)
                            else told
                        if (isMe && old != null &&
                            (old.mute && !user.mute || old.suppress && !user.suppress ||
                                old.channel != user.channel))
                            captureOpening = Any()
                        val choice = if (old == null) s.localChoices[user.name] else null
                        val updated = s.copy(users = s.users + (session to user.with(choice)))
                        if (isMe && f.has(5)) updated.confirmReturn() else updated
                    }
                }
                if (commentIsMissing(f)) {
                    link.missingComments.add(session)
                    requestMissingText(link)
                }
            }
            11 -> addMessage(link, state.value.incomingMessage(f))
            12 -> {
                val reason = denialText(f.int(5), f.text(4)).take(2000)
                // Let sendText finish assigning the ping stamp even on a very fast refusal.
                val refused =
                    if (f.refusesText()) synchronized(link) { link.unconfirmed.takeOldestSent() }
                    else null
                publish(link) {
                    val state = if (link.synced && !f.refusesText()) it.pauseReturn() else it
                    state.copy(
                        error = reason,
                        messages =
                            if (refused == null) state.messages
                            else state.messages.map { message ->
                                if (message.id == refused) message.copy(refusal = reason) else message
                            },
                    )
                }
            }
            15 ->
                when {
                    f.has(1) && f.has(2) && f.has(3) -> {
                        link.crypt.setKey(f.bytes(1), f.bytes(2), f.bytes(3))
                        // Voice stays on TCP until the server answers a UDP ping, so ask now
                        // rather than at the first 5 s tick.
                        bestEffort {
                            link.sendUdp(VoiceWire.ping(monotonicMillis() * 1000, link.modern))
                        }
                    }
                    f.has(3) -> link.crypt.resync(f.bytes(3))
                    else ->
                        if (link.crypt.valid)
                            link.send(15, Proto().bytes(2, link.crypt.encryptIV).build())
                }
            18 ->
                mutableState.update {
                    it.copy(
                        registeredUsers =
                            f.messages(1).associate { user -> user.int(1) to user.text(2) }
                    )
                }
            20 ->
                mutableState.update { s ->
                    val channels =
                        if (f.bool(3)) s.channels.mapValues { it.value.copy(permissions = null) }
                        else s.channels
                    val channel = channels[f.int(1)]
                    s.copy(
                        permissions = if (f.int(1) == 0 && f.has(2)) f.long(2) else s.permissions,
                        channels =
                            if (channel != null && f.has(2))
                                channels + (channel.id to channel.copy(permissions = f.long(2)))
                            else channels,
                    )
                }
            22 ->
                mutableState.update {
                    it.copy(userStats = userStatsText(it.users[f.int(1)]?.name ?: "User", f))
                }
            24 ->
                mutableState.update {
                    it.copy(
                        maxBandwidth = f.int(1, it.maxBandwidth),
                        allowHtml = if (f.has(3)) f.bool(3) else it.allowHtml,
                        maxText = f.int(4, it.maxText),
                        maxImage = f.int(5, it.maxImage),
                    )
                }
            26 -> if (link.synced) onPlugin(f.int(1), f.text(4), f.bytes(3))
        }
    }

    /**
     * The server keeps sending us voice over UDP until we tunnel a packet ourselves, so someone who
     * only listens would hear nothing. It passes a tunnelled ping on to nobody.
     */
    private fun askForTunnel(link: Link) {
        if (link.askedForTunnel) return
        link.askedForTunnel = true
        link.send(1, VoiceWire.ping(monotonicMillis() * 1000, link.modern))
    }

    /** Asks for the text behind the hashes in the roster. The server answers after the sync. */
    private fun requestMissingText(link: Link) {
        if (!link.synced) return
        val request = Proto()
        link.missingComments.forEach { request.number(2, it) }
        link.missingDescriptions.forEach { request.number(3, it) }
        link.missingComments.clear()
        link.missingDescriptions.clear()
        val message = request.build()
        if (message.isNotEmpty()) link.send(23, message)
    }

    private class UntrustedCertificate(message: String = "Server certificate was not trusted") :
        Exception(message)

    private class Rejected(val type: Int, message: String) : Exception(message)

    private class CertificateAccepted(val fingerprint: String) : Exception("The certificate was accepted; connecting again")

    private class Link {
        var roster = SessionState()
        @Volatile
        var closed = false
            private set

        @Volatile private var raw: Socket? = null
        @Volatile private var socket: SSLSocket? = null
        @Volatile var output: OutputStream? = null
        @Volatile private var udp: DatagramSocket? = null
        @Volatile private var udpTarget: InetSocketAddress? = null
        @Volatile var chain: Array<X509Certificate>? = null
        @Volatile var authType: String? = null
        @Volatile var modern = true
        @Volatile var synced = false
        /** What the server last said about you. */
        @Volatile var isSelfMuted = false
        @Volatile var isSelfDeaf = false
        @Volatile var lastUdp = 0L
        @Volatile var askedForTunnel = false
        val sequence = AtomicLong()
        val crypt = CryptState()
        val missingComments = mutableSetOf<Int>()
        val missingDescriptions = mutableSetOf<Int>()
        val pace = ServerPace()
        /** Your messages by id, with the time of the ping whose answer confirms them. */
        val unconfirmed = ConcurrentHashMap<String, Long>()
        private var lastPing = 0L
        val whispers = WhisperSender(::send)

        @Synchronized
        fun send(type: Int, data: ByteArray) {
            (output ?: error("Connection is closed")).writeFrame(type, data)
        }

        /**
         * Mumble confirms no message. It handles what we send in order, so its answer to a ping
         * right after a text means that it had the text.
         */
        @Synchronized
        fun sendText(id: String, data: ByteArray) {
            send(11, data)
            ping(confirming = id)
        }

        @Synchronized
        fun ping(confirming: String? = null) {
            lastPing = maxOf(monotonicMillis() * 1000, lastPing + 1)
            if (confirming != null) unconfirmed[confirming] = lastPing
            send(
                3,
                Proto()
                    .number(1, lastPing)
                    .number(2, crypt.good)
                    .number(3, crypt.late)
                    .number(4, crypt.lost)
                    .build(),
            )
        }

        fun attach(raw: Socket) {
            this.raw = raw
            if (closed) close()
        }

        fun attach(socket: SSLSocket) {
            this.socket = socket
            if (closed) close()
        }

        fun attach(udp: DatagramSocket, target: InetSocketAddress) {
            udpTarget = target
            this.udp = udp
            if (closed) close()
        }

        fun sendUdp(data: ByteArray) {
            val socket = udp ?: return
            val encrypted = crypt.encrypt(data)
            socket.send(DatagramPacket(encrypted, encrypted.size, udpTarget))
        }

        fun close() {
            closed = true
            bestEffort { raw?.close() }
            bestEffort { socket?.close() }
            bestEffort { udp?.close() }
            output = null
        }
    }

    companion object {
        const val SPEAKING = Long.MAX_VALUE
        private const val SPEECH_TIMEOUT_MILLIS = 300L
        private const val MAX_DATAGRAM = 2048
        private const val USERNAME_RETRIES_BEFORE_RENAME = 2
        private const val SELF_FLAGS_CHECK_MILLIS = 2000L
        private const val SELF_FLAGS_TRIES = 5
    }
}
