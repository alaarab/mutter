package com.alaarab.mutter.audio

/**
 * Servers drop voice that goes over their limit, and count each packet's IP, UDP, encryption and
 * voice headers towards it.
 */
object VoiceBitrate {
    private const val PACKET_OVERHEAD_BITS = (20 + 8 + 4 + 12) * 8
    private const val PACKETS_PER_SECOND = 50
    private const val MINIMUM = 8000

    /** A [maxBandwidth] of 0 means the server gave no limit. */
    fun limited(bitrate: Int, maxBandwidth: Int): Int =
        if (maxBandwidth <= 0) bitrate
        else
            minOf(bitrate, maxBandwidth - PACKET_OVERHEAD_BITS * PACKETS_PER_SECOND)
                .coerceAtLeast(MINIMUM)
}
