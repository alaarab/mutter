package com.alaarab.mutter.audio

import com.alaarab.mutter.data.SessionState
import com.alaarab.mutter.data.User
import com.alaarab.mutter.data.WhisperHold
import com.alaarab.mutter.data.WhisperTarget

internal class CaptureGate(
    state: SessionState,
    mode: String,
    focusAvailable: Boolean,
    held: Boolean,
    hold: WhisperHold,
    private val opening: Any? = null,
) {
    val whisper = hold.audience
    val origin = state.self
    val allowed =
        !hold.blocked && focusAvailable && state.mediaReady &&
            origin?.let { !it.selfMute && !it.selfDeaf && !it.mute && !it.suppress } == true
    val target =
        when {
            !allowed -> null
            hold.held -> 1
            mode == "continuous" || mode == "vad" || mode == "ptt" && held -> 0
            else -> null
        }

    fun openedAfter(previous: CaptureGate?): Boolean =
        target != null &&
            (previous == null || previous.target != target || previous.opening !== opening ||
                origin?.sameRoomAs(previous.origin) != true ||
                target == 1 && previous.whisper != whisper)

    fun samples(
        before: CaptureGate,
        frame: SpeechFrame,
        pcm: ShortArray,
        silence: ShortArray,
    ): ShortArray {
        if (frame.silent || before.target == null || before.opening !== opening) return silence
        if (before.target == 1 && frame.target != 1) return silence
        if (origin?.sameRoomAs(before.origin) != true) return silence
        if (target == 1 && (before.target != 1 || before.whisper != whisper)) return silence
        return pcm
    }
}

internal class CaptureBuffer(capacity: Int, private val readAvailable: (ShortArray) -> Int) {
    private val queued = ShortArray(capacity)
    private var previous: CaptureGate? = null

    fun observe(gate: CaptureGate) {
        if (gate.openedAfter(previous)) {
            val count = readAvailable(queued)
            check(count >= 0) { "Microphone read failed ($count)" }
        }
        previous = gate
    }
}

/** One 20 ms frame for the encoder. [end] marks the last frame of a stretch of speech. */
data class SpeechFrame(
    val target: Int,
    val end: Boolean = false,
    val silent: Boolean = false,
    val whisper: WhisperTarget? = null,
    val origin: User? = null,
)

/**
 * Turns "who hears the microphone now" into the frames to encode.
 *
 * Speech has to end with an encoded frame that carries the terminator flag, because Murmur 1.5
 * and the desktop client discard voice packets without audio. Listeners who never get a
 * terminator conceal a loss after every sentence, and their playout delay grows each time.
 */
class SpeechFrames {
    private var current: Int? = null
    private var whisperTail = 0
    private var audience: WhisperTarget? = null

    /** [wanted] is the voice target, or null to stop talking; [allowed] is false while muted. */
    fun next(
        wanted: Int?,
        allowed: Boolean,
        whisper: WhisperTarget? = null,
        origin: User? = null,
    ): List<SpeechFrame> = buildList {
        val previous = current
        if ((whisperTail > 0 || previous == 1) && audience != whisper) {
            whisperTail = if (allowed) maxOf(0, whisperTail - 1) else 0
            if (previous == 1)
                add(SpeechFrame(1, end = true, silent = true, whisper = audience, origin = origin))
            current = null
            return@buildList
        }
        // The microphone delivers late: what comes just after a whisper was still whispered.
        val target = if (wanted == 0 && whisperTail > 0) 1 else wanted
        whisperTail = if (wanted == 1) WHISPER_TAIL_FRAMES else maxOf(0, whisperTail - 1)
        // Only someone who simply stopped talking ends on the live microphone: what is said while
        // muted, or already meant for someone else, must not reach the previous target.
        if (previous != null && previous != target)
            add(
                SpeechFrame(
                    previous,
                    end = true,
                    silent = target != null || !allowed,
                    whisper = audience,
                    origin = origin,
                )
            )
        if (target != null) {
            audience = if (target == 1) whisper else null
            add(SpeechFrame(target, whisper = audience, origin = origin))
        }
        current = target
    }

    private companion object {
        const val WHISPER_TAIL_FRAMES = 5
    }
}
