package com.alaarab.mutter.ui

import com.alaarab.mutter.data.Channel
import com.alaarab.mutter.data.User
import org.junit.Assert.assertEquals
import org.junit.Test

class HeadcountsTest {
    private fun tree(vararg parents: Pair<Int, Int>) =
        parents.associate { (id, parent) -> id to Channel(id, parent) }

    private fun people(vararg channels: Int) =
        channels.mapIndexed { session, channel -> User(session, channel = channel) }

    @Test
    fun onlyDirectOccupantsUseCapacity() {
        assertEquals("1/2 · 4 total", occupancyLabel(1, 2, 4))
        assertEquals("0/2", occupancyLabel(0, 2, 0))
        assertEquals("4", occupancyLabel(1, 0, 4))
    }

    @Test
    fun peopleCountTowardsEveryChannelAboveThem() {
        val channels = tree(0 to -1, 1 to 0, 2 to 1, 3 to 0)
        val counts = headcounts(channels, people(0, 1, 2, 2))
        assertEquals(4, counts[0])
        assertEquals(3, counts[1])
        assertEquals(2, counts[2])
        assertEquals(null, counts[3])
    }

    @Test
    fun channelsThatAreTheirOwnAncestorCountEachPersonOnce() {
        assertEquals(mapOf(0 to 1), headcounts(tree(0 to 0), people(0)))
        assertEquals(mapOf(1 to 1, 2 to 1), headcounts(tree(1 to 2, 2 to 1), people(1)))
    }
}
