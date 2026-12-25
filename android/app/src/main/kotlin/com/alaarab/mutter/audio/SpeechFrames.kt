package com.alaarab.mutter.audio

/** One 20 ms frame for the encoder. [end] marks the last frame of a stretch of speech. */
data class SpeechFrame(val target: Int, val end: Boolean = false, val silent: Boolean = false)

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

    /** [wanted] is the voice target, or null to stop talking; [allowed] is false while muted. */
    fun next(wanted: Int?, allowed: Boolean): List<SpeechFrame> = buildList {
        val previous = current
        // The microphone delivers late: what comes just after a whisper was still whispered.
        val target = if (wanted == 0 && whisperTail > 0) 1 else wanted
        whisperTail = if (wanted == 1) WHISPER_TAIL_FRAMES else maxOf(0, whisperTail - 1)
        // Only someone who simply stopped talking ends on the live microphone: what is said while
        // muted, or already meant for someone else, must not reach the previous target.
        if (previous != null && previous != target)
            add(SpeechFrame(previous, end = true, silent = target != null || !allowed))
        if (target != null) add(SpeechFrame(target))
        current = target
    }

    private companion object {
        const val WHISPER_TAIL_FRAMES = 5
    }
}
