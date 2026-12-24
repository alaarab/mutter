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

    /** [target] is the voice target, or null to stop talking; [allowed] is false while muted. */
    fun next(target: Int?, allowed: Boolean): List<SpeechFrame> = buildList {
        val previous = current
        // Only someone who simply stopped talking ends on the live microphone: what is said while
        // muted, or already meant for someone else, must not reach the previous target.
        if (previous != null && previous != target)
            add(SpeechFrame(previous, end = true, silent = target != null || !allowed))
        if (target != null) add(SpeechFrame(target))
        current = target
    }
}
