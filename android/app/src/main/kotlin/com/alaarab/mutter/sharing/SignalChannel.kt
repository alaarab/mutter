package com.alaarab.mutter.sharing

import com.alaarab.mutter.protocol.MumbleConnection
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

class SignalChannel(private val client: MumbleConnection, private val scope: CoroutineScope) {
    private val codec = SignalCodec()
    private val queue = SignalQueue()
    private val listeners = mutableListOf<(Int, JSONObject) -> Unit>()
    private var pump: Job? = null

    fun listen(listener: (Int, JSONObject) -> Unit) {
        listeners.add(listener)
    }

    fun receive(sender: Int, dataId: String, bytes: ByteArray) {
        if (dataId != DATA_ID || sender !in client.state.value.users) return
        val payload = codec.receive(sender, bytes) ?: return
        val message =
            runCatching { JSONObject(payload.toString(Charsets.UTF_8)) }.getOrNull() ?: return
        val id = message.optString("id")
        if (id.isBlank() || id.length > MAXIMUM_ID_LENGTH || message.optString("t").isBlank())
            return
        scope.launch { listeners.forEach { listener -> listener(sender, message) } }
    }

    fun send(receivers: List<Int>, message: JSONObject, replaces: String? = null) {
        val online = receivers.filter { it in client.state.value.users }
        if (online.isEmpty()) return
        val fragments =
            runCatching { codec.encode(message.toString().toByteArray()) }.getOrNull() ?: return
        val essential = message.optString("t") in listOf("announce", "stop")
        scope.launch {
            queue.add(online, fragments, replaces, essential)
            if (pump?.isActive != true) pump = scope.launch { drain() }
        }
    }

    /** Forgets a message still waiting under [replaces]. */
    fun drop(replaces: String) {
        scope.launch { queue.drop(replaces) }
    }

    fun clear() {
        pump?.cancel()
        pump = null
        queue.clear()
    }

    private suspend fun drain() {
        while (true) {
            delay(queue.delayMillis() ?: return)
            queue.take()?.let { client.sendPlugin(it.receivers, it.data) }
        }
    }

    companion object {
        const val DATA_ID = "mutter/rtc"
        const val MAXIMUM_ID_LENGTH = 256
    }
}
