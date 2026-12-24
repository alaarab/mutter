package com.alaarab.mutter.protocol

import com.alaarab.mutter.data.Channel
import com.alaarab.mutter.data.SessionLimits
import com.alaarab.mutter.data.User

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
fun Channel.updatedBy(f: Fields): Channel =
    copy(
        parent = f.int(2, parent),
        name = SessionLimits.name(f.text(3, name)),
        description =
            if (descriptionIsMissing(f)) ""
            else SessionLimits.profileText(f.text(DESCRIPTION, description)),
        temporary = if (f.has(8)) f.bool(8) else temporary,
        position = f.int(9, position),
        maxUsers = f.int(11, maxUsers),
    )

/**
 * A reconnect replaces the whole roster, but muting someone for yourself, or changing their
 * volume, has to outlast it. Matched by name, which is unique on a server, because sessions are
 * numbered again when the server restarts.
 */
fun Map<Int, User>.withLocalChoicesFrom(previous: Map<Int, User>): Map<Int, User> {
    val chosen = previous.values.filter { it.localMute || it.volume != 1f }.associateBy { it.name }
    if (chosen.isEmpty()) return this
    return mapValues { (_, user) ->
        chosen[user.name]?.let { user.copy(localMute = it.localMute, volume = it.volume) } ?: user
    }
}
