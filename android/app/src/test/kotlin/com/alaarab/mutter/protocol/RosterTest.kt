package com.alaarab.mutter.protocol

import com.alaarab.mutter.data.Channel
import com.alaarab.mutter.data.LocalChoice
import com.alaarab.mutter.data.MediaState
import com.alaarab.mutter.data.SessionState
import com.alaarab.mutter.data.User
import com.alaarab.mutter.data.WhisperTarget
import org.junit.Assert.*
import org.junit.Test

class RosterTest {
    private fun Proto.fields() = Proto.parse(build())

    @Test
    fun anOpenUserSheetCannotFollowAReusedSessionEvenWithTheSameName() {
        val person = User(7, name = "Sam", arrival = 1)
        val call = SessionState(status = "connected", users = mapOf(7 to person))
        assertEquals(person, call.currentUser(person))
        assertNull(call.copy(status = "reconnecting").currentUser(person))
        val next = person.copy(arrival = 2)
        assertNull(call.copy(users = mapOf(7 to next)).currentUser(person))
        val muted = person.updatedBy(Proto().bool(6, true).fields())
        assertEquals(muted, call.copy(users = mapOf(7 to muted)).currentUser(person))
    }

    @Test
    fun aPartialStateChangesOnlyWhatItCarries() {
        val user =
            User(7, name = "Sam", channel = 3, selfMute = true, comment = "a", listening = setOf(1))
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
    fun localMuteAndVolumeFollowTheNameToANewSession() {
        val choices = mapOf("Muted" to LocalChoice(true, 1f), "Quiet" to LocalChoice(false, 0.4f))
        // The server restarted: everyone has another number.
        val fresh =
            listOf(
                    User(1, name = "Plain", channel = 5),
                    User(2, name = "Muted", channel = 6),
                    User(3, name = "Quiet"),
                )
                .associateBy { it.session }
        val restored = fresh.withChoices(choices)
        assertEquals(fresh.getValue(1), restored.getValue(1))
        assertEquals(User(2, name = "Muted", channel = 6, localMute = true), restored[2])
        assertEquals(User(3, name = "Quiet", volume = 0.4f), restored[3])
    }

    @Test
    fun aWhisperOrMessageFollowsTheNameAndNeverTheNumber() {
        fun session(vararg names: String) =
            SessionState(
                me = 1,
                users = names.withIndex().associate { (i, name) -> i + 1 to User(i + 1, name = name) },
            )
        fun receivers(state: SessionState, target: WhisperTarget) =
            state.registrationOf(target).fields().messages(2).map { it.numbers(1) }
        val toBravo = WhisperTarget(people = setOf("Bravo"))
        assertEquals(listOf(listOf(2)), receivers(session("Me", "Bravo", "Charlie"), toBravo))
        // The server restarted, and Charlie was back before Bravo.
        assertEquals(listOf(listOf(3)), receivers(session("Me", "Charlie", "Bravo"), toBravo))
        assertEquals(emptyList<Any>(), receivers(session("Me", "Charlie"), toBravo))
        assertNull(session("Me", "Charlie").someone("Bravo"))
        assertNull("You are not someone else", session("Me").someone("Me"))
    }

    @Test
    fun privateDestinationsRequireTheSameGuestOrAccount() {
        val original = User(7, name = "Guest", hash = "first", arrival = 1)
        val replacement = original.copy(hash = "second", arrival = 2)
        val target = WhisperTarget(recipients = setOf(original.recipient))
        assertFalse(original.recipient.matches(replacement))
        assertFalse(SessionState(users = mapOf(7 to replacement)).canHear(target))
        assertTrue(SessionState(users = mapOf(8 to original.copy(session = 8))).canHear(target))
        assertFalse(original.copy(hash = "").recipient.matches(replacement))
        assertTrue(original.copy(registered = 0).recipient.matches(replacement.copy(registered = 0)))
    }

    @Test
    fun aDropoutReturnsYouToTheChannelYouWereIn() {
        fun session(inChannel: Int, gaming: String = "Gaming") =
            SessionState(
                me = 1,
                users = mapOf(1 to User(1, name = "Me", channel = inChannel)),
                channels = mapOf(0 to Channel(0, name = "Root"), 1 to Channel(1, name = gaming)),
            )
        val lost = session(inChannel = 1).channel
        assertEquals(1, session(inChannel = 0).returnTo(lost))
        assertNull("The server put you back already", session(inChannel = 1).returnTo(lost))
        assertNull("Its number is another channel's", session(0, gaming = "Staff").returnTo(lost))
        assertNull("The first connection", session(inChannel = 0).returnTo(SessionState().channel))
    }

    @Test
    fun mediaStaysPausedUntilTheReturnIsConfirmed() {
        fun inChannel(id: Int) =
            SessionState(
                status = "connected",
                me = 7,
                users = mapOf(7 to User(7, channel = id)),
                channels = mapOf(0 to Channel(0, name = "Root"), 4 to Channel(4, name = "Private")),
            )
        val root = inChannel(0)
        val privateRoom = inChannel(4)
        val pending = root.restoreMedia(privateRoom)
        assertFalse(pending.mediaReady)
        assertFalse(pending.confirmReturn().mediaReady)
        assertFalse(root.restoreMedia(pending).mediaReady)
        assertTrue(pending.copy(users = privateRoom.users).confirmReturn().mediaReady)
        assertFalse(root.restoreMedia(pending.pauseReturn()).mediaReady)
        assertFalse(root.copy(channels = root.channels - 4).restoreMedia(privateRoom).mediaReady)
    }

    @Test
    fun aSecondDropoutCannotRequestAReplacementChannel() {
        val privateRoom =
            SessionState(
                status = "connected",
                me = 7,
                users = mapOf(7 to User(7, channel = 4)),
                channels = mapOf(0 to Channel(0, name = "Root"), 4 to Channel(4, name = "Private")),
            )
        val first =
            privateRoom.copy(me = 8, users = mapOf(8 to User(8))).restoreMedia(privateRoom)
        assertEquals(4, first.returnRequest()!!.fields().int(5))
        val second =
            first.copy(
                me = 9,
                users = mapOf(9 to User(9)),
                channels = first.channels + (4 to Channel(4, name = "Replacement")),
            ).restoreMedia(first)
        assertEquals(MediaState.Paused, second.media)
        assertNull(second.restoring)
        assertNull(second.returnRequest())
        assertFalse(second.copy(users = mapOf(9 to User(9, channel = 4))).confirmReturn().mediaReady)
    }

    @Test
    fun aShoutKeepsToItsChannelAndNotToItsNumber() {
        fun session(channel: Channel?) =
            SessionState(
                me = 1,
                users = mapOf(1 to User(1, name = "Me", channel = 4)),
                channels = listOfNotNull(Channel(0, name = "Root"), channel).associateBy { it.id },
            )
        fun channels(state: SessionState, target: WhisperTarget) =
            state.registrationOf(target).fields().messages(2).map { it.numbers(2) }
        val target = WhisperTarget(channel = 4, channelName = "Private")
        val now = session(Channel(4, name = "Private"))
        assertEquals(listOf(listOf(4)), channels(now, target))
        assertTrue(now.canHear(target))
        val renamed = Channel(4, name = "Private").updatedBy(Proto().text(3, "Secret").fields())
        assertEquals("Secret", renamed.name)
        assertEquals(listOf(listOf(4)), channels(session(renamed), target))
        // After a dropout the server sends only the name it has now.
        fun back(name: String) =
            mapOf(4 to Channel(4, name = name)).rememberingNames(mapOf(4 to renamed))[4]
        assertEquals(listOf(listOf(4)), channels(session(back("Secret")), target))
        assertEquals(emptyList<Any>(), channels(session(back("Everyone")), target))
        // The channel was removed, and then another one got its number.
        for (later in listOf(session(null), session(Channel(4, name = "Everyone")))) {
            assertEquals(emptyList<Any>(), channels(later, target))
            assertFalse(later.canHear(target))
        }
    }

    @Test
    fun aCallLastsWhileItsConnectionIsRestored() {
        for (status in listOf("reconnecting", "authenticating", "certificate"))
            assertTrue(status, SessionState(status, reconnectAttempt = 1).inCall)
        assertTrue(SessionState("connected").inCall)
        assertFalse(SessionState("disconnected", reconnectAttempt = 3).inCall)
        assertFalse(SessionState("authenticating").inCall)
    }
}
