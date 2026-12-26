package com.alaarab.mutter.protocol

import com.alaarab.mutter.monotonicMillis

/**
 * The server drops texts, mute changes and channel changes without a word when they come faster
 * than this. Like the server, it starts to count the time again when it gives something back.
 */
class ServerPace(private val now: () -> Long = ::monotonicMillis) {
    private var stored = BURST
    private var since = now()

    private val regained
        get() = ((now() - since) / MILLIS).toInt()

    val left: Int
        @Synchronized get() = minOf(BURST, stored + regained)

    internal val textAvailable
        get() = left > 1

    /** Takes one, unless that leaves fewer than [keeping]. */
    @Synchronized
    fun spend(keeping: Int = 0): Boolean {
        val available = left
        if (available <= keeping) return false
        if (available == BURST || regained > 0) since = now()
        stored = available - 1
        return true
    }

    companion object {
        const val BURST = 5
        /** The server gives one back for each whole second. What comes a little early gets none. */
        const val MILLIS = 1100L
    }
}
