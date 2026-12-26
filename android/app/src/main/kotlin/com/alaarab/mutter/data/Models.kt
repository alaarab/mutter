package com.alaarab.mutter.data

import java.util.UUID

data class Server(
    val id: String = UUID.randomUUID().toString(),
    val name: String = "",
    val host: String = "",
    val port: Int = 64738,
    val username: String = "",
    val password: String = "",
    val tokens: List<String> = emptyList(),
    val fingerprint: String = "",
    val identity: String = "default",
    val favorite: Boolean = false,
    val lastUsed: Long = 0,
) {
    /** Whether connecting would only repeat the call to [other]. */
    fun joinsLike(other: Server?) =
        other != null &&
            this ==
                other.copy(
                    name = name,
                    fingerprint = fingerprint,
                    favorite = favorite,
                    lastUsed = lastUsed,
                )
}

data class Settings(
    val theme: String = "carbon",
    val appearance: String = "system",
    val voiceMode: String = "ptt",
    val bitrate: Int = 40000,
    val threshold: Float = .035f,
    val noiseSuppression: Boolean = true,
    val echoCancellation: Boolean = true,
    val autoGain: Boolean = true,
    val speaker: Boolean = false,
    val hideEmpty: Boolean = false,
    val keepAwake: Boolean = false,
    val stun: String = "stun:stun.l.google.com:19302",
    val turn: String = "",
    val turnUser: String = "",
    val turnPassword: String = "",
    val defaultUsername: String = "",
    val selfMute: Boolean = false,
    val selfDeaf: Boolean = false,
)

data class Channel(
    val id: Int,
    val parent: Int = -1,
    val name: String = "",
    val description: String = "",
    val position: Int = 0,
    val temporary: Boolean = false,
    val permissions: Long? = null,
    val maxUsers: Int = 0,
    val formerNames: Set<String> = emptySet(),
) {
    /**
     * Whether this is the channel that had [name] when someone chose it. The server gives the
     * number of a removed channel to a new one, so the number alone does not tell.
     */
    fun goesBy(name: String?) = name == this.name || name in formerNames
}

data class User(
    val session: Int,
    val name: String = "",
    val channel: Int = 0,
    val registered: Int = -1,
    val selfMute: Boolean = false,
    val selfDeaf: Boolean = false,
    val mute: Boolean = false,
    val deaf: Boolean = false,
    val suppress: Boolean = false,
    val priority: Boolean = false,
    val comment: String = "",
    val hash: String = "",
    val talkingUntil: Long = 0,
    val localMute: Boolean = false,
    val volume: Float = 1f,
    val listening: Set<Int> = emptySet(),
    val arrival: Long = 0,
) {
    val recipient
        get() = Recipient(name, registered, hash, arrival)

    fun sameRoomAs(other: User?) =
        other != null && session == other.session && arrival == other.arrival && channel == other.channel
}

data class Recipient(val name: String, val account: Int, val hash: String, val arrival: Long) {
    fun matches(user: User): Boolean =
        when {
            account >= 0 -> account == user.registered
            name != user.name -> false
            hash.isNotBlank() -> hash == user.hash
            else -> arrival != 0L && arrival == user.arrival
        }
}

/** Who hears a whisper: people by name, or a channel by number and name. Numbers are reused. */
data class WhisperTarget(
    val people: Set<String> = emptySet(),
    val recipients: Set<Recipient> = emptySet(),
    val channel: Int? = null,
    val channelName: String = "",
    val children: Boolean = false,
)

internal data class WhisperHold(
    val audience: WhisperTarget? = null,
    val held: Boolean = false,
    val blocked: Boolean = false,
) {
    fun select(target: WhisperTarget) =
        if (target == audience) this else copy(audience = target, blocked = blocked || held)

    fun button(down: Boolean) =
        if (down == held) this else copy(held = down, blocked = blocked && !down)
}

/** How loud someone is for you alone. */
data class LocalChoice(val mute: Boolean, val volume: Float)

data class ChatMessage(
    val id: String = UUID.randomUUID().toString(),
    val sender: Int? = null,
    val name: String,
    val html: String,
    val channel: Int? = null,
    val direct: Int? = null,
    val own: Boolean = false,
    val time: Long = System.currentTimeMillis(),
    val destination: Recipient? = null,
    val channelName: String? = null,
    /** The connection was lost before the server had it. */
    val isLost: Boolean = false,
    val refusal: String? = null,
    val author: Recipient? = null,
)

data class CertificatePrompt(
    val fingerprint: String,
    val previous: String,
    val subject: String,
    val validUntil: String,
)

data class IdentityInfo(val id: String, val name: String, val fingerprint: String)

enum class MediaState { Ready, Restoring, Paused }

data class SessionState(
    val status: String = "disconnected",
    val server: Server? = null,
    val me: Int? = null,
    val channels: Map<Int, Channel> = emptyMap(),
    val users: Map<Int, User> = emptyMap(),
    /** By name, for when they or you reconnect: the server numbers sessions again. */
    val localChoices: Map<String, LocalChoice> = emptyMap(),
    val messages: List<ChatMessage> = emptyList(),
    val permissions: Long = 0,
    val version: String = "",
    val welcome: String = "",
    val udp: Boolean = false,
    val ping: Long = 0,
    val error: String? = null,
    val certificate: CertificatePrompt? = null,
    val allowHtml: Boolean = true,
    val maxImage: Int = 131072,
    val maxText: Int = 5000,
    val maxBandwidth: Int = 0,
    val userStats: String? = null,
    val registeredUsers: Map<Int, String> = emptyMap(),
    val log: List<String> = emptyList(),
    val reconnectAttempt: Int = 0,
    val unread: Int = 0,
    val media: MediaState = MediaState.Ready,
    val restoring: Channel? = null,
) {
    val connected
        get() = status == "connected"

    val mediaReady
        get() = connected && media == MediaState.Ready

    /** Also while a lost connection is being restored. */
    val inCall
        get() = connected || reconnectAttempt > 0 && status != "disconnected"

    val self
        get() = users[me]

    val channel
        get() = channels[self?.channel ?: 0]

    fun currentUser(selected: User?): User? {
        if (!connected || selected == null) return null
        return users[selected.session]?.takeIf {
            it.arrival == selected.arrival && selected.recipient.matches(it)
        }
    }

    /** Someone else by their name, which is theirs alone here. Session numbers pass to other people. */
    fun someone(name: String): User? = users.values.firstOrNull { it.name == name && it.session != me }

    fun resolve(recipient: Recipient): User? =
        users.values.firstOrNull { it.session != me && recipient.matches(it) }

    fun can(permission: Long, channel: Int? = null): Boolean {
        val value = if (channel == null) permissions else channels[channel]?.permissions ?: 0L
        return value and 1L != 0L || value and permission != 0L
    }
}
