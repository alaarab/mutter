package com.alaarab.mutter.audio

import com.alaarab.mutter.data.SessionState
import com.alaarab.mutter.data.WhisperTarget

internal class CaptureGate(
    state: SessionState,
    mode: String,
    focusAvailable: Boolean,
    held: Boolean,
    whisperHeld: Boolean,
    val whisper: WhisperTarget?,
) {
    val allowed =
        focusAvailable && state.mediaReady &&
            state.self?.let { !it.selfMute && !it.selfDeaf && !it.mute && !it.suppress } == true
    val target =
        when {
            !allowed -> null
            whisperHeld -> 1
            mode == "continuous" || mode == "vad" || mode == "ptt" && held -> 0
            else -> null
        }

    fun samples(
        before: CaptureGate,
        frame: SpeechFrame,
        pcm: ShortArray,
        silence: ShortArray,
    ): ShortArray {
        if (frame.silent || before.target == null) return silence
        if (before.target == 1 && frame.target != 1) return silence
        if (target == 1 && (before.target != 1 || before.whisper != whisper)) return silence
        return pcm
    }
}

/** One 20 ms frame for the encoder. [end] marks the last frame of a stretch of speech. */
data class SpeechFrame(
    val target: Int,
    val end: Boolean = false,
    val silent: Boolean = false,
    val whisper: WhisperTarget? = null,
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
    ): List<SpeechFrame> = buildList {
        val previous = current
        if ((whisperTail > 0 || previous == 1) && audience != whisper) {
            whisperTail = maxOf(0, whisperTail - 1)
            if (previous == 1) add(SpeechFrame(1, end = true, silent = true, whisper = audience))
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
                )
            )
        if (target != null) {
            audience = if (target == 1) whisper else null
            add(SpeechFrame(target, whisper = audience))
        }
        current = target
    }

    private companion object {
        const val WHISPER_TAIL_FRAMES = 5
    }
}
