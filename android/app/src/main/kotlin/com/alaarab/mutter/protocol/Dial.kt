package com.alaarab.mutter.protocol

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket

/**
 * Connects to the first of a server's [addresses] that answers: a name often has an IPv6 and an
 * IPv4 address while Murmur listens on only one of them. [opened] is given each socket before it
 * connects, so that closing it cancels the wait. Throws the first failure when none answers.
 */
fun dial(
    addresses: Array<InetAddress>,
    port: Int,
    timeoutMillis: Int,
    opened: (Socket) -> Unit,
): Socket {
    var failure: IOException? = null
    for (address in addresses) {
        val socket = Socket()
        opened(socket)
        try {
            socket.connect(InetSocketAddress(address, port), timeoutMillis)
            return socket
        } catch (error: IOException) {
            socket.close()
            failure = failure ?: error
        }
    }
    throw failure ?: IOException("The server has no address")
}
