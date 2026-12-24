package com.alaarab.mutter.sharing

import com.alaarab.mutter.monotonicMillis

/**
 * Signalling fragments waiting to be sent. Murmur silently drops plugin data after a burst of 15
 * messages and then 4 a second, so these stay under that with a burst of 12 and then 3 a second.
 */
class SignalQueue(private val clock: () -> Long = ::monotonicMillis) {
    class Fragment(
        val receivers: List<Int>,
        val data: ByteArray,
        val message: Long,
        val replaces: String?,
        val essential: Boolean,
    )

    private val waiting = ArrayDeque<Fragment>()
    private var nextMessage = 0L
    private var tokens = BURST
    private var refilledAt = clock()

    /**
     * Queues one message. A newer message with the same [replaces] takes the place of one still
     * waiting. When the queue is full the oldest message goes, unless it is [essential]: an
     * announce or stop is sent only once, so a dropped one would never be made up for.
     */
    fun add(
        receivers: List<Int>,
        fragments: List<ByteArray>,
        replaces: String?,
        essential: Boolean,
    ) {
        if (replaces != null) drop(replaces)
        val message = nextMessage++
        fragments.forEach { waiting.addLast(Fragment(receivers, it, message, replaces, essential)) }
        while (waiting.size > CAPACITY) {
            val oldest = waiting.firstOrNull { !it.essential } ?: return
            waiting.removeAll { it.message == oldest.message }
        }
    }

    fun drop(replaces: String) {
        waiting.removeAll { it.replaces == replaces }
    }

    fun clear() {
        waiting.clear()
    }

    /** Milliseconds until [take] has something to send, or null when nothing is waiting. */
    fun delayMillis(): Long? {
        if (waiting.isEmpty()) return null
        refill()
        return if (tokens >= 1) 0 else ((1 - tokens) * 1000 / PER_SECOND).toLong() + 1
    }

    fun take(): Fragment? {
        refill()
        if (tokens < 1) return null
        return waiting.removeFirstOrNull()?.also { tokens -= 1 }
    }

    private fun refill() {
        val now = clock()
        tokens = minOf(BURST, tokens + (now - refilledAt) * PER_SECOND / 1000)
        refilledAt = now
    }

    companion object {
        const val CAPACITY = 60
        const val BURST = 12.0
        const val PER_SECOND = 3.0
    }
}
