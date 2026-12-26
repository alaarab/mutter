package com.alaarab.mutter.protocol

import com.alaarab.mutter.data.Channel
import com.alaarab.mutter.data.LocalChoice
import com.alaarab.mutter.data.MediaState
import com.alaarab.mutter.data.SessionLimits
import com.alaarab.mutter.data.SessionState
import com.alaarab.mutter.data.User
import com.alaarab.mutter.data.WhisperTarget

private const val COMMENT = 14
private const val COMMENT_HASH = 16
private const val DESCRIPTION = 5
private const val DESCRIPTION_HASH = 10

/** Murmur sends only a hash for text of 128 characters or more; the text has to be asked for. */
fun commentIsMissing(userState: Fields) = userState.has(COMMENT_HASH) && !userState.has(COMMENT)

fun descriptionIsMissing(channelState: Fields) =
    channelState.has(DESCRIPTION_HASH) && !channelState.has(DESCRIPTION)

/** This user after a UserState message, which carries only what changed. */
fun User.updatedBy(f: Fields): User {
    fun boolean(field: Int, previous: Boolean) = if (f.has(field)) f.bool(field) else previous
    return copy(
        name = SessionLimits.name(f.text(3, name)),
        registered = f.int(4, registered),
        channel = f.int(5, channel),
        mute = boolean(6, mute),
        deaf = boolean(7, deaf),
        suppress = boolean(8, suppress),
        selfMute = boolean(9, selfMute),
        selfDeaf = boolean(10, selfDeaf),
        comment =
            if (commentIsMissing(f)) "" else SessionLimits.profileText(f.text(COMMENT, comment)),
        hash = f.text(15, hash),
        priority = boolean(18, priority),
        listening = listening + f.numbers(21) - f.numbers(22).toSet(),
    )
}

/** This channel after a ChannelState message, which carries only what changed. */
fun Channel.updatedBy(f: Fields): Channel {
    val newName = SessionLimits.name(f.text(3, name))
    return copy(
        parent = f.int(2, parent),
        name = newName,
        formerNames = if (name.isEmpty() || name == newName) formerNames else formerNames + name,
        description =
            if (descriptionIsMissing(f)) ""
            else SessionLimits.profileText(f.text(DESCRIPTION, description)),
        temporary = if (f.has(8)) f.bool(8) else temporary,
        position = f.int(9, position),
        maxUsers = f.int(11, maxUsers),
    )
}

/** These channels with the names they had [before] a dropout too, if they are still the same ones. */
fun Map<Int, Channel>.rememberingNames(before: Map<Int, Channel>) = mapValues { (id, channel) ->
    val earlier = before[id]?.takeIf { it.name == channel.name }
    if (earlier == null) channel
    else channel.copy(formerNames = channel.formerNames + earlier.formerNames)
}

/**
 * The channel to go back to after a dropout from [lost]. The server puts anyone it has not registered
 * in its default channel, where they would go on talking to other people. It reuses the numbers of
 * channels that are gone, so the name has to match too.
 */
fun SessionState.returnTo(lost: Channel?): Int? =
    lost?.id?.takeIf { it != self?.channel && isStillThere(it, lost.name) }

internal fun SessionState.restoreMedia(previous: SessionState): SessionState {
    if (previous.media == MediaState.Paused) return copy(media = MediaState.Paused, restoring = null)
    val lost = previous.restoring ?: previous.channel ?: return this
    return when {
        !isStillThere(lost.id, lost.name) -> copy(media = MediaState.Paused, restoring = null)
        self?.channel == lost.id -> copy(media = MediaState.Ready, restoring = null)
        else -> copy(media = MediaState.Restoring, restoring = lost)
    }
}

internal fun SessionState.returnRequest(): Proto? {
    if (media != MediaState.Restoring || restoring == null || me == null) return null
    return Proto().number(1, me).number(5, restoring.id)
}

internal fun SessionState.confirmReturn(): SessionState {
    val lost = restoring ?: return this
    return if (self?.channel == lost.id && isStillThere(lost.id, lost.name))
        copy(media = MediaState.Ready, restoring = null)
    else this
}

internal fun SessionState.pauseReturn(): SessionState =
    if (restoring == null) this else copy(media = MediaState.Paused, restoring = null)

private fun SessionState.isStillThere(channel: Int, name: String) =
    channels[channel]?.goesBy(name) == true

private fun SessionState.listeners(target: WhisperTarget): List<Int> =
    if (target.recipients.isEmpty()) target.people.mapNotNull { someone(it)?.session }
    else target.recipients.mapNotNull { person ->
        someone(person.name)?.takeIf(person::matches)?.session
    }

/** Whether [target] has anyone to hear it now. */
fun SessionState.canHear(target: WhisperTarget): Boolean =
    listeners(target).isNotEmpty() ||
        target.channel?.let { isStillThere(it, target.channelName) } == true

/** The VoiceTarget message that points target 1 at [target], or at nobody when they are all gone. */
fun SessionState.registrationOf(target: WhisperTarget): Proto {
    val people = listeners(target)
    val receivers = Proto()
    people.forEach { receivers.number(1, it) }
    if (target.channel != null && isStillThere(target.channel, target.channelName))
        receivers.number(2, target.channel).bool(5, target.children)
    return Proto().number(1, 1).apply { if (canHear(target)) message(2, receivers) }
}

internal class WhisperSender(private val write: (Int, ByteArray) -> Unit) {
    private var registered: WhisperTarget? = null

    @Synchronized
    fun send(state: SessionState, audience: WhisperTarget, packet: ByteArray) {
        if (registered !== audience) {
            write(19, state.registrationOf(audience).build())
            registered = audience
        }
        write(1, packet)
    }
}

fun User.with(choice: LocalChoice?): User =
    if (choice == null) this else copy(localMute = choice.mute, volume = choice.volume)

fun Map<Int, User>.withChoices(choices: Map<String, LocalChoice>): Map<Int, User> =
    if (choices.isEmpty()) this else mapValues { (_, user) -> user.with(choices[user.name]) }
