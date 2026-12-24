package com.alaarab.mutter.ui

import com.alaarab.mutter.data.Server
import com.alaarab.mutter.data.sameEndpoint

private val hostSeparator = Regex("[\\s/]")

/**
 * This server with the typed login, or null when no connection could use it. The trusted
 * certificate belongs to the address, so a new address starts without one.
 */
fun Server.withLogin(host: String, port: String, username: String): Server? {
    val address = host.trim()
    val user = username.trim()
    val portNumber = port.trim().toIntOrNull()?.takeIf { it in 1..65535 } ?: return null
    if (address.isEmpty() || user.isEmpty() || address.contains(hostSeparator)) return null
    val edited = copy(host = address, port = portNumber, username = user)
    return if (edited.sameEndpoint(this)) edited else edited.copy(fingerprint = "")
}
