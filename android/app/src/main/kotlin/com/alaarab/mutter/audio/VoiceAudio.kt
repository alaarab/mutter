package com.alaarab.mutter.audio

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.*
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import com.alaarab.mutter.bestEffort
import com.alaarab.mutter.data.AppStore
import com.alaarab.mutter.monotonicMillis
import com.alaarab.mutter.protocol.MumbleConnection
import com.alaarab.mutter.protocol.VoicePacket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.sqrt
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow

class VoiceAudio(
    private val context: Context,
    private val store: AppStore,
    private val client: MumbleConnection,
) {
    val level = MutableStateFlow(0f)
    val transmitting = MutableStateFlow(false)
    val pausedByAnotherApp = MutableStateFlow(false)

    @Volatile
    var held = false
        set(value) {
            if (value && !field) client.captureOpening = Any()
            field = value
            if (value) reclaimFocus()
        }

    init {
        store.onVoiceModeChange = {
            held = false
            client.captureOpening = Any()
        }
    }

    /** Only the button that sets this may clear it, or the rest goes to the whole channel. */
    var whisperHeld: Boolean
        get() = client.whisperHold.held
        set(value) {
            if (value && !whisperHeld) client.captureOpening = Any()
            client.whisperHold = client.whisperHold.button(value)
            if (value) reclaimFocus()
        }

    @Volatile
    var focusAvailable = true
        set(value) {
            if (value && !field) client.captureOpening = Any()
            field = value
        }
    @Volatile private var started = false
    private var job: Job? = null
    private var usesBluetoothSco = false
    val hasMicrophone
        get() = job != null

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val streams = ConcurrentHashMap<Int, Playback>()
    private val manager = context.getSystemService(AudioManager::class.java)
    private var recorder: AudioRecord? = null
    private val deviceCallback =
        object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(devices: Array<out AudioDeviceInfo>) {
                route()
            }

            override fun onAudioDevicesRemoved(devices: Array<out AudioDeviceInfo>) {
                route()
            }
        }
    private val focus =
        AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(attributes())
            .setAcceptsDelayedFocusGain(true)
            .setWillPauseWhenDucked(false)
            .setOnAudioFocusChangeListener(
                { change -> focusChanged(change) },
                android.os.Handler(android.os.Looper.getMainLooper()),
            )
            .build()

    private fun focusChanged(change: Int) {
        when (change) {
            AudioManager.AUDIOFOCUS_GAIN,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> focusAvailable = true
            else -> {
                focusAvailable = false
                held = false
            }
        }
        pausedByAnotherApp.value = started && !focusAvailable
    }

    private fun requestFocus() {
        val result = manager.requestAudioFocus(focus)
        focusAvailable = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        pausedByAnotherApp.value = started && !focusAvailable
    }

    fun reclaimFocus() {
        if (started && !focusAvailable) requestFocus()
    }

    fun start() {
        if (job != null) return
        started = true
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        requestFocus()
        manager.registerAudioDeviceCallback(
            deviceCallback,
            android.os.Handler(android.os.Looper.getMainLooper()),
        )
        route()
        if (
            context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
                PackageManager.PERMISSION_GRANTED
        )
            return
        job = scope.launch {
            var lastFailure: String? = null
            while (isActive) {
                try {
                    capture()
                } catch (error: Exception) {
                    val failure = "Audio: ${error.message}"
                    if (isActive && failure != lastFailure) client.note(failure)
                    lastFailure = failure
                }
                // The system can take the microphone away in the middle of a call; try again.
                delay(AUDIO_RETRY_MILLIS)
            }
        }
    }

    private fun captureGate(mode: String) =
        CaptureGate(
            client.state.value,
            mode,
            focusAvailable,
            held,
            client.whisperHold,
            client.captureOpening,
        )

    /** Sends the microphone until the call ends. [start] has checked the permission. */
    @android.annotation.SuppressLint("MissingPermission")
    private fun CoroutineScope.capture() {
        var encoder: OpusEncoder? = null
        var input: AudioRecord? = null
        val effects = mutableListOf<android.media.audiofx.AudioEffect>()
        val send = { packet: ByteArray, frame: SpeechFrame ->
            if (isActive) client.sendAudio(packet, frame.end, frame.target, frame.whisper, frame.origin)
        }
        try {
            val minimum =
                AudioRecord.getMinBufferSize(
                    48000,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                )
            val record =
                AudioRecord.Builder()
                    .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
                    .setAudioFormat(
                        AudioFormat.Builder()
                            .setSampleRate(48000)
                            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .build()
                    )
                    .setBufferSizeInBytes(maxOf(minimum, MICROPHONE_FRAME_SAMPLES * 8))
                    .build()
            input = record
            require(record.state == AudioRecord.STATE_INITIALIZED) { "Microphone could not start" }
            recorder = record
            if (AcousticEchoCanceler.isAvailable())
                AcousticEchoCanceler.create(record.audioSessionId)?.let {
                    it.enabled = store.settings.value.echoCancellation
                    effects.add(it)
                }
            if (NoiseSuppressor.isAvailable())
                NoiseSuppressor.create(record.audioSessionId)?.let {
                    it.enabled = store.settings.value.noiseSuppression
                    effects.add(it)
                }
            if (AutomaticGainControl.isAvailable())
                AutomaticGainControl.create(record.audioSessionId)?.let {
                    it.enabled = store.settings.value.autoGain
                    effects.add(it)
                }
            record.startRecording()
            val pcm = ShortArray(MICROPHONE_FRAME_SAMPLES)
            val silence = ShortArray(MICROPHONE_FRAME_SAMPLES)
            val buffer = CaptureBuffer(record.bufferSizeInFrames) {
                record.read(it, 0, it.size, AudioRecord.READ_NON_BLOCKING)
            }
            val speech = SpeechFrames()
            var hangover = 0L
            var bitrate = -1
            while (isActive) {
                val before = captureGate(store.settings.value.voiceMode)
                buffer.observe(before)
                val count = record.read(pcm, 0, pcm.size, AudioRecord.READ_BLOCKING)
                if (count < 0) error("Microphone read failed ($count)")
                // A blocking read comes up short only when the recorder is being stopped.
                if (count < pcm.size) continue
                val settings = store.settings.value
                val gate = captureGate(settings.voiceMode)
                buffer.observe(gate)
                val wantedBitrate =
                    VoiceBitrate.limited(settings.bitrate, client.state.value.maxBandwidth)
                if (bitrate != wantedBitrate) {
                    encoder?.run {
                        drain(send)
                        release()
                    }
                    encoder = OpusEncoder(wantedBitrate)
                    bitrate = wantedBitrate
                }
                var sum = 0.0
                for (sample in pcm) {
                    val value = sample.toDouble() / 32768
                    sum += value * value
                }
                val rms = sqrt(sum / count).toFloat()
                level.value = rms.coerceIn(0f, 1f)
                val now = monotonicMillis()
                if (rms > settings.threshold) hangover = now + 250
                val target =
                    if (gate.target == 0 && settings.voiceMode == "vad" && now >= hangover) null
                    else gate.target
                val frames = speech.next(target, gate.allowed, gate.whisper, before.origin)
                frames.forEach { frame ->
                    encoder?.encode(gate.samples(before, frame, pcm, silence), frame)
                }
                encoder?.drain(send)
                transmitting.value = frames.any { !it.end }
            }
        } finally {
            bestEffort { input?.stop() }
            input?.release()
            if (recorder === input) recorder = null
            effects.forEach { it.release() }
            encoder?.release()
            level.value = 0f
            transmitting.value = false
        }
    }

    fun stop() {
        started = false
        held = false
        pausedByAnotherApp.value = false
        job?.cancel()
        job = null
        bestEffort { recorder?.stop() }
        streams.values.forEach { it.close() }
        streams.clear()
        manager.unregisterAudioDeviceCallback(deviceCallback)
        manager.abandonAudioFocusRequest(focus)
        if (Build.VERSION.SDK_INT >= 31) manager.clearCommunicationDevice()
        else {
            useBluetoothSco(false)
        }
        manager.mode = AudioManager.MODE_NORMAL
    }

    fun restart() {
        stop()
        start()
    }

    /** After the output was chosen. Outside a call it would put a headset in call mode. */
    fun reroute() {
        if (started) route(restart = true)
    }

    private fun route(restart: Boolean = false) {
        runCatching {
                // The system can end the headset's call link by itself, during a phone call.
                if (restart && Build.VERSION.SDK_INT < 31) useBluetoothSco(false)
                applyRoute()
            }
            .onFailure { client.note("Audio route: ${it.message}") }
    }

    @Suppress("DEPRECATION")
    private fun applyRoute() {
        val speaker = store.settings.value.speaker
        if (Build.VERSION.SDK_INT >= 31) {
            val devices = manager.availableCommunicationDevices
            val device =
                if (speaker) devices.find { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                else
                    devices.firstOrNull {
                        it.type in
                            setOf(
                                AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
                                AudioDeviceInfo.TYPE_BLE_HEADSET,
                                AudioDeviceInfo.TYPE_HEARING_AID,
                                AudioDeviceInfo.TYPE_WIRED_HEADSET,
                                AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
                                AudioDeviceInfo.TYPE_USB_HEADSET,
                                AudioDeviceInfo.TYPE_USB_DEVICE,
                            )
                    } ?: devices.find { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
            device?.let { manager.setCommunicationDevice(it) }
        } else {
            manager.isSpeakerphoneOn = speaker
            useBluetoothSco(
                !speaker &&
                    manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any {
                        it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                    }
            )
        }
    }

    /** Android 10 counts the starts, so a second one would keep the headset in call mode. */
    @Suppress("DEPRECATION")
    private fun useBluetoothSco(use: Boolean) {
        if (use == usesBluetoothSco) return
        usesBluetoothSco = use
        if (use) manager.startBluetoothSco() else manager.stopBluetoothSco()
        manager.isBluetoothScoOn = use
    }

    fun receive(packet: VoicePacket) {
        if (packet.opus.isEmpty()) {
            if (packet.end) streams[packet.session]?.offer(packet)
            return
        }
        val state = client.state.value
        if (state.self?.selfDeaf == true || state.self?.deaf == true || !focusAvailable) return
        val user = state.users[packet.session] ?: return
        if (user.localMute) return
        if (!streams.containsKey(packet.session) && !makeRoom()) return
        val playback = streams.computeIfAbsent(packet.session) { Playback(it) }
        if (!playback.offer(packet)) {
            // The stream just shut down after a long silence; start a fresh one.
            streams.remove(packet.session, playback)
            streams.computeIfAbsent(packet.session) { Playback(it) }.offer(packet)
        }
    }

    /** Android gives an app 40 AudioTracks. Someone who fell silent makes way for a new speaker. */
    private fun makeRoom(): Boolean {
        if (streams.size < MAXIMUM_STREAMS) return true
        val idle = streams.entries.firstOrNull { it.value.isIdle } ?: return false
        idle.value.close()
        streams.remove(idle.key, idle.value)
        return true
    }

    /**
     * One speaker: a jitter buffer and a writer thread at audio priority. Blocking 10 ms writes
     * to the AudioTrack pace the thread, so playout runs on the hardware clock rather than on
     * packet arrival.
     */
    private inner class Playback(private val session: Int) {
        private val decoder = OpusDecoder()
        private val playout = Playout(session, decoder)
        @Volatile private var running = true
        val isIdle
            get() = playout.isIdle

        init {
            Thread({ run() }, "Mutter playout $session").apply {
                isDaemon = true
                start()
            }
        }

        private fun run() {
            android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
            var track: AudioTrack? = null
            var hasPlayed = false
            try {
                decoder.start()
                track =
                    AudioTrack.Builder()
                        .setAudioAttributes(attributes())
                        .setAudioFormat(
                            AudioFormat.Builder()
                                .setSampleRate(48000)
                                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                .build()
                        )
                        .setBufferSizeInBytes(
                            // The jitter buffer absorbs network delay; this only has to cover
                            // scheduling, and every byte of it is added latency.
                            maxOf(
                                AudioTrack.getMinBufferSize(
                                    48000,
                                    AudioFormat.CHANNEL_OUT_MONO,
                                    AudioFormat.ENCODING_PCM_16BIT,
                                ),
                                TRACK_BUFFER_BYTES,
                            )
                        )
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build()
                track.play()
                val frame = FloatArray(FRAME_SAMPLES)
                val out = ShortArray(FRAME_SAMPLES)
                var volume = -1f
                var idleFrames = 0
                var framesSinceReport = 0
                while (running) {
                    val written = playout.render(frame, FRAME_SAMPLES)
                    idleFrames = if (written == 0 && playout.isIdle) idleFrames + 1 else 0
                    if (idleFrames > IDLE_FRAMES_BEFORE_CLOSE) break
                    val wanted = volume()
                    if (wanted != volume) {
                        // AudioTrack ramps volume changes itself.
                        track.setVolume(wanted)
                        volume = wanted
                    }
                    for (index in 0 until FRAME_SAMPLES) {
                        out[index] = (frame[index].coerceIn(-1f, 1f) * 32767).toInt().toShort()
                    }
                    val result = track.write(out, 0, FRAME_SAMPLES, AudioTrack.WRITE_BLOCKING)
                    if (result < 0) error("AudioTrack write failed ($result)")
                    hasPlayed = true
                    if (++framesSinceReport >= 100) {
                        framesSinceReport = 0
                        playout
                            .diagnosticsSummary(android.os.SystemClock.elapsedRealtime())
                            ?.let { client.note(it) }
                    }
                }
            } catch (error: Exception) {
                if (running) client.note("Playback: ${error.message}")
                if (running && !hasPlayed) {
                    track?.release()
                    track = null
                    decoder.release()
                    // Still listed meanwhile, or every packet would start one that fails again.
                    Thread.sleep(AUDIO_RETRY_MILLIS)
                }
            } finally {
                running = false
                bestEffort { track?.stop() }
                track?.release()
                decoder.release()
                streams.remove(session, this@Playback)
            }
        }

        private fun volume(): Float {
            val current = client.state.value
            val user = current.users[session]
            val silent =
                user?.localMute == true ||
                    current.self?.selfDeaf == true ||
                    current.self?.deaf == true ||
                    !focusAvailable
            return if (silent) 0f else (user?.volume ?: 0f).coerceIn(0f, 1f)
        }

        /** Returns false once the stream has shut down. */
        fun offer(packet: VoicePacket): Boolean {
            if (!running) return false
            playout.push(packet.frame, packet.opus, packet.end)
            return true
        }

        fun close() {
            running = false
        }
    }

    /** MediaCodec's Opus encoder. It runs in another process and answers a bit later, in order. */
    private class OpusEncoder(bitrate: Int) {
        private val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
        private val inFlight = ArrayDeque<SpeechFrame>()
        private var timestamp = 0L

        init {
            try {
                codec.configure(
                    MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, 48000, 1)
                        .apply {
                            setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
                            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, MICROPHONE_FRAME_SAMPLES * 2)
                        },
                    null,
                    null,
                    MediaCodec.CONFIGURE_FLAG_ENCODE,
                )
                codec.start()
            } catch (error: Exception) {
                codec.release()
                throw error
            }
        }

        fun encode(pcm: ShortArray, frame: SpeechFrame) {
            val index = codec.dequeueInputBuffer(ENCODE_WAIT_MICROS)
            if (index < 0) return
            codec.getInputBuffer(index)!!.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().put(pcm)
            codec.queueInputBuffer(index, 0, pcm.size * 2, timestamp, 0)
            timestamp += pcm.size * 1000000L / 48000
            inFlight.addLast(frame)
        }

        /** Hands over what is encoded, waiting a moment for the newest frame so it goes out now. */
        fun drain(send: (ByteArray, SpeechFrame) -> Unit) {
            if (inFlight.isEmpty()) return
            drain(codec, { if (inFlight.isEmpty()) 0 else ENCODE_WAIT_MICROS }) { packet ->
                inFlight.removeFirstOrNull()?.let { send(packet, it) }
            }
        }

        fun release() {
            bestEffort { codec.stop() }
            codec.release()
        }
    }

    /**
     * MediaCodec's Opus decoder used one packet at a time. It has no loss concealment or FEC
     * entry point, which is why Playout conceals by itself.
     */
    private class OpusDecoder : Playout.Decoder {
        private var codec: MediaCodec? = null
        private val info = MediaCodec.BufferInfo()
        private val shorts = ShortArray(Playout.MAXIMUM_FRAME_SAMPLES)
        private var timestamp = 0L

        fun start() {
            val header = ByteBuffer.allocate(19).order(ByteOrder.LITTLE_ENDIAN)
            header
                .put("OpusHead".toByteArray())
                .put(1)
                .put(1)
                .putShort(0)
                .putInt(48000)
                .putShort(0)
                .put(0)
            fun nanoseconds(value: Long) =
                ByteBuffer.allocate(8).order(ByteOrder.nativeOrder()).putLong(value).also {
                    it.flip()
                }
            val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, 48000, 1)
            format.setByteBuffer("csd-0", ByteBuffer.wrap(header.array()))
            format.setByteBuffer("csd-1", nanoseconds(0))
            format.setByteBuffer("csd-2", nanoseconds(80000000))
            // Kept before it is configured, so that release() frees it even if that fails.
            val created = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
            codec = created
            created.configure(format, null, null, 0)
            created.start()
        }

        // The decoder is never flushed between utterances: a flush makes the Android decoder
        // discard the 80 ms seek pre-roll, and the gain ramp already hides any leftover state.
        override fun decode(packet: ByteArray, length: Int, output: FloatArray): Int {
            val codec = codec ?: return -1
            val input = codec.dequeueInputBuffer(DECODE_WAIT_MICROS)
            if (input < 0) return -1
            codec.getInputBuffer(input)!!.apply {
                clear()
                put(packet, 0, length)
            }
            codec.queueInputBuffer(input, 0, length, timestamp, 0)
            timestamp += 10000
            var count = 0
            var attempts = 0
            while (count < output.size) {
                val index =
                    codec.dequeueOutputBuffer(info, if (count == 0) DECODE_WAIT_MICROS else 0)
                if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
                if (index < 0) {
                    if (count == 0 && ++attempts < 4) continue
                    break
                }
                if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                    val samples = minOf(info.size / 2, output.size - count, shorts.size)
                    codec.getOutputBuffer(index)!!.apply {
                        position(info.offset)
                        limit(info.offset + info.size)
                        order(ByteOrder.nativeOrder()).asShortBuffer().get(shorts, 0, samples)
                    }
                    for (sample in 0 until samples) output[count + sample] = shorts[sample] / 32768f
                    count += samples
                }
                codec.releaseOutputBuffer(index, false)
            }
            return if (count == 0) -1 else count
        }

        fun release() {
            bestEffort { codec?.stop() }
            codec?.release()
            codec = null
        }
    }

    companion object {
        private const val FRAME_SAMPLES = 480
        private const val TRACK_BUFFER_BYTES = 48 * 40 * 2
        private const val IDLE_FRAMES_BEFORE_CLOSE = 3000
        private const val MAXIMUM_STREAMS = 32
        private const val DECODE_WAIT_MICROS = 5000L
        private const val ENCODE_WAIT_MICROS = 10000L
        private const val MICROPHONE_FRAME_SAMPLES = 960
        private const val AUDIO_RETRY_MILLIS = 2000L

        private fun attributes() =
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()

        fun drain(
            codec: MediaCodec,
            waitMicros: () -> Long = { 0 },
            output: (ByteArray) -> Unit,
        ) {
            val info = MediaCodec.BufferInfo()
            while (true) {
                val index = codec.dequeueOutputBuffer(info, waitMicros())
                if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
                if (index < 0) break
                if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                    val data = ByteArray(info.size)
                    codec.getOutputBuffer(index)!!.apply {
                        position(info.offset)
                        limit(info.offset + info.size)
                        get(data)
                    }
                    output(data)
                }
                codec.releaseOutputBuffer(index, false)
            }
        }
    }
}
