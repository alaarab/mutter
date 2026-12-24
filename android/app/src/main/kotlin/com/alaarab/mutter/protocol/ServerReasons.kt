package com.alaarab.mutter.protocol

/** Why the server refused the connection: its own words, or what the Reject type means. */
fun rejectionText(type: Int, reason: String): String =
    reason.ifBlank {
        when (type) {
            1 -> "The server doesn't support this version of Mutter."
            2 -> "The server doesn't allow this username."
            3 -> "Wrong password for this username."
            4 -> "Wrong server password."
            5 -> "This username is already in use."
            6 -> "The server is full."
            7 -> "This server requires a certificate."
            8 -> "The server couldn't check your sign-in."
            9 -> "The server isn't accepting new connections."
            else -> "The server rejected the connection."
        }
    }

/** Why the server refused an action. Murmur sends only the PermissionDenied type for most of them. */
fun denialText(type: Int, reason: String): String =
    reason.ifBlank {
        when (type) {
            1 -> "You don't have permission for that."
            2 -> "Only the SuperUser can do that."
            3 -> "That channel name isn't allowed."
            4 -> "That message is too long for this server."
            6 -> "That isn't allowed in a temporary channel."
            7 -> "That requires a certificate."
            8 -> "That username isn't allowed."
            9 -> "That channel is full."
            10 -> "Channels are nested too deeply."
            11 -> "The server has too many channels."
            12 -> "That channel has too many listeners."
            13 -> "You're listening to too many channels."
            else -> "The server denied this action."
        }
    }
