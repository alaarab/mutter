package com.alaarab.mutter.ui

import com.alaarab.mutter.data.Channel
import com.alaarab.mutter.data.User

/** How many people are in each channel or anywhere below it. Empty channels are left out. */
fun headcounts(channels: Map<Int, Channel>, users: Collection<User>): Map<Int, Int> {
    val counts = mutableMapOf<Int, Int>()
    for (user in users) {
        var id: Int? = user.channel
        val seen = mutableSetOf<Int>()
        while (id != null && seen.add(id)) {
            counts[id] = (counts[id] ?: 0) + 1
            id = channels[id]?.parent
        }
    }
    return counts
}

fun occupancyLabel(direct: Int, capacity: Int, total: Int): String =
    when {
        capacity > 0 && total > direct -> "$direct/$capacity · $total total"
        capacity > 0 -> "$direct/$capacity"
        else -> total.toString()
    }
