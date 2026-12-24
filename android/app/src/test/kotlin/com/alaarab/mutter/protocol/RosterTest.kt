package com.alaarab.mutter.protocol

import com.alaarab.mutter.data.Channel
import com.alaarab.mutter.data.User
import org.junit.Assert.*
import org.junit.Test

class RosterTest {
    private fun Proto.fields() = Proto.parse(build())

    @Test
    fun aPartialStateChangesOnlyWhatItCarries() {
        val user =
            User(7, name = "Sam", channel = 3, selfMute = true, comment = "hi", listening = setOf(1))
        assertEquals(user, user.updatedBy(Proto().number(1, 7).fields()))
        val moved = user.updatedBy(Proto().number(5, 4).bool(9, false).number(21, 2).fields())
        assertEquals(user.copy(channel = 4, selfMute = false, listening = setOf(1, 2)), moved)
        val channel = Channel(2, parent = 0, name = "Lounge", description = "Hello", maxUsers = 5)
        assertEquals(channel, channel.updatedBy(Proto().number(1, 2).fields()))
    }

    @Test
    fun aHashWithoutTextDropsTheOldTextAndIsReportedMissing() {
        val userState = Proto().number(1, 7).bytes(16, ByteArray(20)).fields()
        assertTrue(commentIsMissing(userState))
        assertEquals("", User(7, comment = "old").updatedBy(userState).comment)
        val channelState = Proto().number(1, 2).bytes(10, ByteArray(20)).fields()
        assertTrue(descriptionIsMissing(channelState))
        assertEquals("", Channel(2, description = "old").updatedBy(channelState).description)

        val answered = Proto().number(1, 7).text(14, "new").fields()
        assertFalse(commentIsMissing(answered))
        assertEquals("new", User(7).updatedBy(answered).comment)
        assertFalse(descriptionIsMissing(Proto().number(1, 2).fields()))
    }

    @Test
    fun localMuteAndVolumeOutlastAReconnect() {
        val previous =
            listOf(
                    User(1, name = "Muted", localMute = true),
                    User(2, name = "Quiet", volume = 0.4f),
                    User(3, name = "Plain"),
                )
                .associateBy { it.session }
        // The server restarted: everyone has another number, and "Plain" now has Muted's.
        val fresh =
            listOf(
                    User(1, name = "Plain", channel = 5),
                    User(2, name = "Muted", channel = 6),
                    User(3, name = "Quiet"),
                    User(4, name = "New"),
                )
                .associateBy { it.session }
        val restored = fresh.withLocalChoicesFrom(previous)
        assertEquals(fresh.getValue(1), restored.getValue(1))
        assertEquals(User(2, name = "Muted", channel = 6, localMute = true), restored[2])
        assertEquals(User(3, name = "Quiet", volume = 0.4f), restored[3])
        assertEquals(fresh.getValue(4), restored.getValue(4))
    }
}
