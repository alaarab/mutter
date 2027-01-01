package com.alaarab.mutter

import android.app.NotificationManager
import android.content.Context
import android.graphics.Bitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.test.platform.app.InstrumentationRegistry
import com.alaarab.mutter.data.MediaState
import com.alaarab.mutter.data.Server
import com.alaarab.mutter.protocol.MumbleConnection
import com.alaarab.mutter.protocol.Proto
import com.alaarab.mutter.protocol.VoicePacket
import com.alaarab.mutter.sharing.ScreenSharer
import com.alaarab.mutter.sharing.SignalChannel
import com.alaarab.mutter.sharing.SignalCodec
import com.alaarab.mutter.sharing.WebRtcRuntime
import com.alaarab.mutter.ui.decodedImages
import com.alaarab.mutter.ui.photoHtml
import java.io.ByteArrayOutputStream
import java.net.Socket
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.dropWhile
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer

class RobustnessTest {
    @get:Rule val ui = createAndroidComposeRule<MainActivity>()
    private val app
        get() = ui.activity.application as MutterApplication

    private val host
        get() = InstrumentationRegistry.getArguments().getString("mumbleHost") ?: "10.0.2.2"

    private val name = "Review-${UUID.randomUUID().toString().take(8)}"
    private val server
        get() = Server(id = name, name = name, host = host, port = 64740, username = name)

    @Before
    fun setup() {
        grantCallPermissions()
        ui.runOnIdle {
            app.disconnect()
            app.forgetTestServers(host)
        }
    }

    @After
    fun cleanup() {
        ui.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        ui.runOnIdle {
            app.disconnect()
            app.client.mute(false)
            app.store.deleteServer(name)
        }
        app.client.onVoice = app.audio::receive
        control("udp", blocked = false)
    }

    private fun control(action: String, blocked: Boolean = false): JSONObject {
        Socket(host, 64744).use { socket ->
            socket.soTimeout = 5000
            val command =
                JSONObject().put("action", action).put("name", name).put("blocked", blocked)
            socket.getOutputStream().write((command.toString() + "\n").toByteArray())
            val result = JSONObject(socket.getInputStream().bufferedReader().readLine())
            assertTrue(result.toString(), result.getBoolean("ok"))
            return result
        }
    }

    private fun begin(target: Server = server) {
        ui.runOnIdle { app.connect(target) }
        ui.waitUntil(15000) { app.client.state.value.certificate != null }
    }

    private fun connect() {
        begin()
        ui.runOnIdle { app.client.answerTrust(true) }
        ui.waitUntil(15000) { app.client.state.value.connected }
    }

    private fun withContinuousVoice(test: () -> Unit) {
        val previous = app.store.settings.value.voiceMode
        try {
            ui.runOnIdle {
                app.client.mute(false)
                app.store.updateSettings { it.copy(voiceMode = "continuous") }
            }
            connect()
            ui.waitUntil(10000) { app.audio.transmitting.value }
            test()
        } finally {
            ui.runOnIdle {
                app.disconnect()
                app.store.updateSettings { it.copy(voiceMode = previous) }
            }
        }
    }

    private fun retryAfterKick(): Int {
        val room = "Private-$name"
        ui.runOnIdle { app.client.action(7, Proto().number(2, 0).text(3, room).bool(8, true)) }
        ui.waitUntil(5000) { app.client.state.value.channel?.name == room }
        val channel = requireNotNull(app.client.state.value.channel).id
        val before = control("stats").getInt("voicePackets")
        ui.waitUntil(5000) { control("stats").getInt("voicePackets") > before }
        control("kick")
        ui.waitUntil(5000) { app.client.state.value.status == "disconnected" }
        ui.runOnIdle { app.client.dismissError() }
        ui.waitUntil(5000) { !app.audio.transmitting.value }
        ui.onNodeWithText(name).performClick()
        ui.waitUntil(15000) { app.client.state.value.connected }
        assertEquals(0, app.client.state.value.self?.channel)
        assertEquals(MediaState.Restoring, app.client.state.value.media)
        ui.waitUntil(5000) { control("stats").optInt("returnChannel") == channel }
        return channel
    }

    private fun denyReturn() {
        control("denyReturn")
        ui.waitUntil(5000) { app.client.state.value.media == MediaState.Paused }
        ui.runOnIdle { app.client.dismissError() }
    }

    @Test
    fun repeatingTheSameNotificationIntentCannotReopenCapture() = withContinuousVoice {
        val manager = app.getSystemService(NotificationManager::class.java)
        ui.waitUntil(5000) { manager.activeNotifications.any { it.id == 1 } }
        val actions = manager.activeNotifications.first { it.id == 1 }.notification.actions
        val mute = actions.first { it.title.toString() == "Mute" }.actionIntent
        val deafen = actions.first { it.title.toString() == "Deafen" }.actionIntent
        mute.send()
        mute.send()
        ui.waitUntil(5000) {
            app.client.state.value.self?.selfMute == true && !app.audio.transmitting.value
        }
        Thread.sleep(300)
        assertTrue(app.client.state.value.self!!.selfMute)
        assertFalse(app.audio.transmitting.value)
        deafen.send()
        deafen.send()
        ui.waitUntil(5000) { app.client.state.value.self?.selfDeaf == true }
        Thread.sleep(300)
        assertTrue(app.client.state.value.self!!.selfDeaf)
        assertFalse(app.audio.transmitting.value)
    }

    @Test
    fun manualRetryAfterKickKeepsContinuousVoiceOutOfRoot() = withContinuousVoice {
        val channel = retryAfterKick()
        ui.waitUntil(5000) { app.audio.hasMicrophone }
        Thread.sleep(400)
        assertFalse(app.audio.transmitting.value)
        assertEquals(0, control("stats").getInt("rootVoice"))
        val before = control("stats").getInt("voicePackets")
        control("confirmReturn")
        ui.waitUntil(5000) {
            app.client.state.value.self?.channel == channel &&
                control("stats").getInt("voicePackets") > before
        }
    }

    @Test
    fun aShareAnnouncedWhilePausedCanOnlyBeWatchedAfterResume() = withContinuousVoice {
        retryAfterKick()
        denyReturn()
        val sender = requireNotNull(app.client.state.value.me)
        val message = """{"t":"announce","id":"test","title":"Slides"}"""
        for (packet in SignalCodec().encode(message.toByteArray())) {
            ui.runOnIdle { app.client.onPlugin(sender, "mutter/rtc", packet) }
        }
        ui.onNodeWithText("Watch Slides").assertIsNotEnabled()
        ui.runOnIdle {
            app.shares.watch(app.shares.shares.value.single())
            assertNull(app.shares.watching.value)
        }
        ui.onNodeWithText("Resume voice and sharing in Root").performClick()
        ui.onNodeWithText("Watch Slides").assertIsEnabled().performClick()
        ui.runOnIdle { assertEquals("test", app.shares.watching.value?.id) }
    }

    private class TestScreen : VideoCapturer {
        var stopped = false

        override fun initialize(
            helper: SurfaceTextureHelper,
            context: Context,
            observer: CapturerObserver,
        ) {}
        override fun startCapture(width: Int, height: Int, framesPerSecond: Int) {}
        override fun changeCaptureFormat(width: Int, height: Int, framesPerSecond: Int) {}
        override fun stopCapture() {
            stopped = true
        }
        override fun dispose() {}
        override fun isScreencast() = true
    }

    private inner class SharePeer(val label: String) : AutoCloseable {
        val client = MumbleConnection(app.store, app.identities)
        val signals = SignalChannel(client, app.scope)
        val received = CopyOnWriteArrayList<String>()
        val session get() = requireNotNull(client.state.value.me)

        init {
            signals.listen { _, message -> received.add(message.getString("t")) }
            client.onPlugin = signals::receive
            client.connect(server.copy(id = "$name-$label", username = label))
            try {
                ui.waitUntil(15000) {
                    client.state.value.connected && app.client.state.value.someone(label) != null
                }
            } catch (failure: Throwable) {
                close()
                throw failure
            }
        }

        fun send(type: String, id: String) {
            val message = JSONObject().put("t", type).put("id", id).put("title", ScreenSharer.TITLE)
            signals.send(listOf(requireNotNull(app.client.state.value.me)), message)
        }

        override fun close() = client.disconnect()
    }

    @Test
    fun movingTheSharerEndsCaptureBeforeTheNewChannelCanWatch() {
        connect()
        val me = requireNotNull(app.client.state.value.me)
        SharePeer("Origin").use { origin ->
            SharePeer("Destination").use { destination ->
                app.client.join(1)
                origin.client.join(1)
                ui.waitUntil(5000) {
                    val state = app.client.state.value
                    state.self?.channel == 1 && state.users[origin.session]?.channel == 1
                }
                val screen = TestScreen()
                ui.runOnIdle { assertTrue(app.sharer.start(screen, 640, 360, 15, ScreenSharer.TITLE)) }
                ui.waitUntil(5000) { "announce" in origin.received }
                val id = requireNotNull(app.sharer.sharing.value).id
                destination.client.action(9, Proto().number(1, me).number(5, 0))
                destination.send("watch", id)
                ui.waitUntil(5000) {
                    "stop" in origin.received && app.client.state.value.self?.channel == 0
                }
                ui.runOnIdle {
                    assertTrue(screen.stopped)
                    assertFalse(app.sharer.isSharing)
                    assertNull(app.sharer.sharing.value)
                }
                ui.onNodeWithText("Screen sharing stopped because you changed channels.")
                    .assertIsDisplayed()
                val marker = """{"t":"stop","id":"marker"}"""
                app.client.sendPlugin(listOf(destination.session), SignalCodec().encode(marker.toByteArray()).single())
                ui.waitUntil(5000) { "stop" in destination.received }
                assertEquals(listOf("stop"), destination.received)
            }
        }
    }

    @Test
    fun identicalScreenTitlesIdentifyAndWatchTheSelectedSender() {
        connect()
        SharePeer("First").use { first ->
            SharePeer("Second").use { second ->
                val peers = listOf(first, second)
                peers.forEach { it.send("announce", "same") }
                ui.waitUntil(5000) { app.shares.shares.value.size == 2 }
                for (peer in peers) {
                    ui.onNode(hasText("Watch Phone screen") and hasText(peer.label))
                        .performScrollTo().performClick()
                    ui.onNodeWithText("${peer.label} · Phone screen").assertIsDisplayed()
                    assertEquals(peer.session, app.shares.watching.value?.sender)
                    ui.waitUntil(5000) { "watch" in peer.received }
                    ui.onNodeWithText("Close").performClick()
                }
                peers.forEach { assertEquals(1, it.received.count { type -> type == "watch" }) }
            }
        }
    }

    @Test
    fun aFifthRapidWatchWaitsThenConnects() {
        connect()
        SharePeer("Screen").use { peer ->
            val runtime = WebRtcRuntime(app)
            val sharer = ScreenSharer(app, runtime, app.store, peer.client, peer.signals)
            val settings = app.store.settings.value
            try {
                ui.runOnIdle {
                    app.store.updateSettings { it.copy(stun = "", turn = "") }
                    assertTrue(sharer.start(TestScreen(), 640, 360, 15, ScreenSharer.TITLE))
                }
                ui.waitUntil(5000) { app.shares.shares.value.size == 1 }
                ui.runOnIdle {
                    val share = app.shares.shares.value.single()
                    repeat(4) {
                        app.shares.watch(share)
                        app.shares.stop()
                    }
                    app.shares.watch(share)
                    assertEquals("Waiting to try again…", app.shares.status.value)
                }
                ui.waitUntil(1500) { peer.received.count { it == "watch" } == 4 }
                ui.waitUntil(15000) { sharer.sharing.value?.viewers == 1 }
                assertEquals(5, peer.received.count { it == "watch" })
            } finally {
                ui.runOnIdle {
                    app.shares.stop()
                    sharer.stop()
                    runtime.factory.dispose()
                    runtime.egl.release()
                    app.store.saveSettings(settings)
                }
            }
        }
    }

    @Test
    fun anUnansweredWatchOffersAnotherAttempt() {
        connect()
        SharePeer("Silent").use { peer ->
            peer.send("announce", "quiet")
            ui.waitUntil(5000) { app.shares.shares.value.size == 1 }
            ui.onNodeWithText("Watch Phone screen").performClick()
            ui.waitUntil(5000) { "watch" in peer.received }
            ui.waitUntil(30000) { app.shares.status.value == "No response from the sharer." }
            ui.onNodeWithText("No response from the sharer.").assertIsDisplayed()
            ui.onNodeWithText("Try again").performClick()
            ui.waitUntil(5000) { peer.received.count { it == "watch" } == 2 }
            assertEquals("Connecting…", app.shares.status.value)
        }
    }

    @Test
    fun continuousVoiceDoesNotClaimToTransmitDuringOrAfterAFailedReturn() = withContinuousVoice {
        retryAfterKick()
        fun checkStatus(label: String) {
            ui.onNodeWithText(label).assertIsDisplayed()
            ui.onNodeWithText("Transmitting").assertDoesNotExist()
            ui.onNodeWithText("Always transmitting").assertDoesNotExist()
        }
        checkStatus("Returning to your channel")
        denyReturn()
        checkStatus("Voice paused")
    }

    private fun loopback(): List<VoicePacket> {
        val received = CopyOnWriteArrayList<VoicePacket>()
        app.client.onVoice = { received.add(it) }
        repeat(5) {
            app.client.sendAudio(
                byteArrayOf(0xf8.toByte(), 0xff.toByte(), 0xfe.toByte()),
                target = 31,
            )
            Thread.sleep(30)
        }
        ui.waitUntil(5000) { received.isNotEmpty() }
        return received.toList()
    }

    @Test
    fun microphoneCaptureHonorsPushToTalkMuteAndRelease() {
        ui.runOnIdle { app.store.saveSettings(app.store.settings.value.copy(voiceMode = "ptt")) }
        connect()
        ui.onNodeWithTag("talkButton").performTouchInput { down(center) }
        ui.waitUntil(10000) { control("stats").getInt("voicePackets") >= 3 }
        assertTrue(app.audio.transmitting.value)
        ui.onNodeWithTag("talkButton").performTouchInput { up() }
        ui.waitUntil(5000) { !app.audio.transmitting.value }
        Thread.sleep(300)
        val released = control("stats").getInt("voicePackets")
        Thread.sleep(400)
        assertEquals(released, control("stats").getInt("voicePackets"))
        ui.runOnIdle { app.client.mute(true) }
        ui.onNodeWithTag("talkButton").performTouchInput { down(center) }
        Thread.sleep(500)
        assertFalse(app.audio.transmitting.value)
        assertEquals(released, control("stats").getInt("voicePackets"))
        ui.onNodeWithTag("talkButton").performTouchInput { up() }
    }

    @Test
    fun aLatchedTalkButtonDoesNotSurviveVoiceModeChanges() {
        ui.runOnIdle {
            val previous = app.store.settings.value.voiceMode
            try {
                app.store.updateSettings { it.copy(voiceMode = "ptt") }
                app.audio.held = true
                app.store.updateSettings { it.copy(voiceMode = "vad") }
                assertFalse(app.audio.held)
                app.store.updateSettings { it.copy(voiceMode = "ptt") }
                assertFalse(app.audio.held)
            } finally {
                app.audio.held = false
                app.store.updateSettings { it.copy(voiceMode = previous) }
            }
        }
    }

    @Test
    fun aFullServerOnReconnectPreservesTheRoomMuteAndDeafen() {
        connect()
        ui.runOnIdle { app.client.join(1) }
        ui.waitUntil(5000) { app.client.state.value.self?.channel == 1 }
        ui.runOnIdle { app.client.deafen(true) }
        val previous = app.client.state.value.me
        control("fullOnce")
        control("drop")
        ui.waitUntil(10000) { app.client.state.value.reconnectAttempt == 2 }
        ui.waitUntil(15000) {
            val state = app.client.state.value
            state.mediaReady && state.me != previous && state.self?.channel == 1
        }
        assertEquals(3, control("stats").getInt("authentications"))
        val self = requireNotNull(app.client.state.value.self)
        assertTrue(self.selfMute)
        assertTrue(self.selfDeaf)
    }

    @Test
    fun aFullServerOnFirstLoginIsTerminal() {
        control("fullOnce")
        begin()
        ui.runOnIdle { app.client.answerTrust(true) }
        ui.waitUntil(5000) { app.client.state.value.status == "disconnected" }
        assertEquals("Server full", app.client.state.value.error)
        assertEquals(1, control("stats").getInt("authentications"))
    }

    @Test
    fun droppedConnectionsReconnectWithoutUnmuting() {
        connect()
        ui.runOnIdle { app.client.deafen(true) }
        repeat(2) {
            val previous = requireNotNull(app.client.state.value.me)
            val previousChannels = app.client.state.value.channels
            val previousUsers = app.client.state.value.users.keys
            runBlocking {
                val reconnected = async(Dispatchers.Default, start = CoroutineStart.UNDISPATCHED) {
                    withTimeout(15000) {
                        app.client.state
                            .dropWhile { it.connected && it.me == previous }
                            .onEach {
                                if (!it.connected) {
                                    assertEquals(previousChannels, it.channels)
                                    assertEquals(previousUsers, it.users.keys)
                                }
                            }
                            .first { it.connected && it.me != previous }
                    }
                }
                control("drop")
                ui.waitUntil(10000) { app.client.state.value.status == "reconnecting" }
                assertEquals(1, app.client.state.value.reconnectAttempt)
                reconnected.await()
            }
            assertNull(app.client.state.value.certificate)
            assertTrue(app.client.state.value.self?.selfMute == true)
            assertTrue(app.client.state.value.self?.selfDeaf == true)
            assertFalse(app.client.state.value.users.containsKey(previous))
        }
        assertEquals(3, control("stats").getInt("authentications"))
        ui.runOnIdle { app.client.mute(false) }
        assertTrue(loopback().isNotEmpty())
    }

    @Test
    fun lostUdpFallsBackToTcpAndRecovers() {
        connect()
        ui.waitUntil(15000) { app.client.state.value.udp }
        loopback()
        assertEquals("udp", control("stats").getString("voiceTransport"))
        try {
            control("udp", blocked = true)
            ui.waitUntil(22000) { !app.client.state.value.udp }
            assertTrue(app.client.state.value.connected)
            loopback()
            assertEquals("tcp", control("stats").getString("voiceTransport"))
        } finally {
            control("udp", blocked = false)
        }
        ui.waitUntil(15000) { app.client.state.value.udp }
        loopback()
        assertEquals("udp", control("stats").getString("voiceTransport"))
    }

    @Test
    fun rejectedUdpNeverDropsTheControlConnection() {
        begin(server.copy(port = 64742))
        ui.runOnIdle { app.client.answerTrust(true) }
        ui.waitUntil(15000) { app.client.state.value.connected }
        val watchUntil = System.currentTimeMillis() + 25000
        while (System.currentTimeMillis() < watchUntil) {
            assertEquals("connected", app.client.state.value.status)
            assertFalse(app.client.state.value.udp)
            Thread.sleep(250)
        }
        assertEquals(1, control("stats").getInt("authentications"))
        assertTrue(loopback().isNotEmpty())
        assertEquals("tcp", control("stats").getString("voiceTransport"))
    }

    @Test
    fun editingASavedServerDoesNotChangeTheActiveCall() {
        connect()
        val edited = server.copy(port = 64742, username = "$name-other", fingerprint = "")
        ui.runOnIdle { app.store.saveServer(edited) }
        control("drop")
        ui.waitUntil(15000) { control("stats").getInt("authentications") == 2 }
        ui.waitUntil(5000) { app.client.state.value.connected }
        assertEquals(name, app.client.state.value.self?.name)
        assertEquals(edited, app.store.servers.value.single { it.id == name })
    }

    @Test
    fun aDeletedCallCertificateStopsReconnectWithAnActionableError() {
        app.identities.create(name, name)
        try {
            begin(server.copy(identity = name))
            ui.runOnIdle { app.client.answerTrust(true) }
            ui.waitUntil(15000) { app.client.state.value.connected }
            ui.runOnIdle {
                val bookmark = app.store.servers.value.single { it.id == name }
                app.store.saveServer(bookmark.copy(identity = "default"))
                app.store.deleteIdentity(name)
            }
            control("drop")
            ui.waitUntil(15000) { app.client.state.value.status == "disconnected" }
            assertEquals(
                "The selected certificate is missing. Choose an identity in server settings.",
                app.client.state.value.error,
            )
            assertEquals(1, control("stats").getInt("authentications"))
        } finally {
            ui.runOnIdle {
                app.disconnect()
                app.store.deleteServer(name)
                if (app.store.identities.value.any { it.id == name }) app.store.deleteIdentity(name)
            }
        }
    }

    @Test
    fun switchingServersWhileConnectedLandsOnTheNewServer() {
        connect()
        val other = server.copy(id = "$name-other", port = 64742)
        try {
            ui.runOnIdle { app.connect(other) }
            ui.waitUntil(15000) {
                app.client.state.value.certificate != null || app.client.state.value.connected
            }
            ui.runOnIdle { app.client.answerTrust(true) }
            ui.waitUntil(15000) {
                app.client.state.value.connected && app.client.state.value.server?.id == other.id
            }
            Thread.sleep(3000)
            assertTrue(app.client.state.value.connected)
            assertEquals(other.id, app.client.state.value.server?.id)
            assertTrue(loopback().isNotEmpty())
        } finally {
            ui.runOnIdle {
                app.disconnect()
                app.store.deleteServer(other.id)
            }
        }
    }

    @Test
    fun messagesBehindSettingsStayUnreadUntilDismissal() {
        connect()
        val peer = MumbleConnection(app.store, app.identities)
        try {
            peer.connect(server.copy(id = "$name-peer", username = "Peer"))
            ui.waitUntil(15000) { peer.state.value.connected }
            ui.onNodeWithTag("tab-chat").performClick()
            ui.onNodeWithContentDescription("Call options").performClick()
            ui.onNodeWithText("Settings").performClick()
            ui.onNodeWithText("Settings").assertIsDisplayed()
            assertNull(peer.sendText("covered"))
            ui.waitUntil(5000) { app.client.state.value.messages.any { it.html == "covered" } }
            ui.runOnIdle { assertEquals(1, app.client.state.value.unread) }
            ui.onNodeWithText("Done").performClick()
            ui.waitUntil(5000) { app.client.state.value.unread == 0 }
        } finally {
            peer.disconnect()
        }
    }

    @Test
    fun privateDraftKeepsItsRecipientWhenReturningToAServer() {
        connect()
        val peer = com.alaarab.mutter.protocol.MumbleConnection(app.store, app.identities)
        val other = server.copy(id = "$name-other", port = 64742)
        try {
            peer.connect(server.copy(id = "$name-peer", username = "Peer"))
            ui.waitUntil(15000) { app.client.state.value.someone("Peer") != null }
            ui.onNodeWithTag("tab-chat").performClick()
            ui.onNode(hasContentDescription("Send to ", substring = true)).performClick()
            ui.onNodeWithText("Peer").performClick()
            ui.onNodeWithText("Message").performTextInput("private draft")
            ui.dismissKeyboard()
            ui.onNodeWithTag("tab-channels").performClick()
            peer.disconnect()
            ui.runOnIdle { app.connect(other) }
            ui.waitUntil(15000) {
                app.client.state.value.certificate != null || app.client.state.value.connected
            }
            ui.runOnIdle { app.client.answerTrust(true) }
            ui.waitUntil(15000) { app.client.state.value.connected }
            ui.runOnIdle { app.connect(app.store.servers.value.first { it.id == name }) }
            ui.waitUntil(15000) { app.client.state.value.connected }
            ui.onNodeWithTag("tab-chat").performClick()
            ui.onNodeWithText("private draft").assertExists()
            ui.onNodeWithContentDescription("Send to Recipient left").assertExists()
            ui.onNodeWithContentDescription("Send message").assertIsNotEnabled()
        } finally {
            peer.disconnect()
            ui.runOnIdle { app.store.deleteServer(other.id) }
        }
    }

    @Test
    fun aReplacementGuestNeedsReselectionForTextAndPhotos() {
        connect()
        val peer = com.alaarab.mutter.protocol.MumbleConnection(app.store, app.identities)
        val guest = server.copy(id = "$name-peer", username = "Peer")
        try {
            peer.connect(guest)
            ui.waitUntil(15000) { app.client.state.value.someone("Peer") != null }
            val selected = app.client.state.value.someone("Peer")!!.recipient
            ui.onNodeWithTag("tab-chat").performClick()
            ui.onNode(hasContentDescription("Send to ", substring = true)).performClick()
            ui.onNodeWithText("Peer").performClick()
            ui.onNodeWithText("Message").performTextInput("private draft")
            ui.dismissKeyboard()
            ui.activityRule.scenario.recreate()
            ui.onNodeWithContentDescription("Send message").assertIsEnabled()
            ui.onNodeWithContentDescription("Attach photo").assertIsEnabled()
            peer.disconnect()
            ui.waitUntil(5000) { app.client.state.value.someone("Peer") == null }
            peer.connect(guest)
            ui.waitUntil(15000) { app.client.state.value.someone("Peer") != null }
            ui.onNodeWithContentDescription("Send message").assertIsNotEnabled()
            ui.onNodeWithContentDescription("Attach photo").assertIsNotEnabled()
            for (html in listOf("private draft", photoHtml(byteArrayOf(1, 2, 3)))) {
                assertEquals("Choose the recipient again.", app.client.sendText(html, selected))
            }
            assertFalse(app.client.state.value.messages.any { it.own })
            ui.onNodeWithContentDescription("Send to Recipient left").performClick()
            ui.onNodeWithText("Peer").performClick()
            ui.onNodeWithContentDescription("Send message").assertIsEnabled()
            ui.onNodeWithContentDescription("Attach photo").assertIsEnabled()
        } finally {
            peer.disconnect()
        }
    }

    @Test
    fun chatReusesWelcomeTextAndCachesPhotosWithoutDataUrls() {
        connect()
        ui.waitUntil(5000) { app.client.state.value.messages.isNotEmpty() }
        val state = app.client.state.value
        assertSame(state.welcome, state.messages.first().html)
        ui.onNodeWithTag("tab-chat").performClick()
        val before = decodedImages.snapshot().keys.toSet()
        repeat(2) { index ->
            val pixels = IntArray(320 * 320) {
                kotlin.random.Random.nextInt() or android.graphics.Color.BLACK
            }
            val bitmap = Bitmap.createBitmap(pixels, 320, 320, Bitmap.Config.ARGB_8888)
            val bytes = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, 85, bytes)
            bitmap.recycle()
            val html = photoHtml(bytes.toByteArray())
            assertTrue(html.length > 50_000)
            assertNull(app.client.sendText(html))
            ui.waitUntil(5000) { (decodedImages.snapshot().keys - before).size == index + 1 }
        }
        ui.onNode(hasScrollToNodeAction()).performScrollToIndex(0)
        ui.runOnIdle { app.disconnect() }
        val keys = decodedImages.snapshot().keys - before
        assertEquals(2, keys.size)
        assertTrue(keys.all { it.length <= 64 && !it.startsWith("data:") })
    }

    @Test
    fun changedCertificateStopsBeforeAuthentication() {
        val previous = List(32) { "00" }.joinToString(":")
        begin(server.copy(fingerprint = previous, password = "must-not-be-sent"))
        ui.onNodeWithText("Server certificate changed").assertIsDisplayed()
        assertEquals(previous, app.client.state.value.certificate?.previous)
        assertEquals(0, control("stats").getInt("authentications"))
        ui.runOnIdle { app.client.answerTrust(false) }
        ui.waitUntil(5000) { app.client.state.value.status == "disconnected" }
        assertEquals(0, control("stats").getInt("authentications"))
        assertEquals(previous, app.store.servers.value.first { it.id == name }.fingerprint)
    }

    @Test
    fun wrongPasswordShowsRejectionWithoutRetrying() {
        begin(server.copy(port = 64745, password = "wrong"))
        ui.runOnIdle { app.client.answerTrust(true) }
        ui.waitUntil(5000) { app.client.state.value.status == "disconnected" }
        ui.onNodeWithText("Wrong server password").assertIsDisplayed()
        Thread.sleep(2500)
        assertEquals(1, control("stats").getInt("authentications"))
        assertNull(app.client.state.value.me)
    }

    @Test
    fun channelChangesRoundTripAndPermissionsAreQueried() {
        connect()
        ui.runOnIdle { app.client.action(7, Proto().number(2, 0).text(3, name)) }
        ui.waitUntil(5000) { app.client.state.value.channels.values.any { it.name == name } }
        val id = app.client.state.value.channels.values.first { it.name == name }.id
        ui.runOnIdle { app.client.join(id) }
        ui.waitUntil(5000) {
            app.client.state.value.self?.channel == id &&
                app.client.state.value.channels[id]?.permissions != null
        }
        assertTrue(app.client.state.value.can(0x40L, id))
        ui.runOnIdle { app.client.action(7, Proto().number(1, id).text(3, "$name-renamed")) }
        ui.waitUntil(5000) { app.client.state.value.channels[id]?.name == "$name-renamed" }
        ui.runOnIdle { app.client.join(0) }
        ui.waitUntil(5000) { app.client.state.value.self?.channel == 0 }
        ui.runOnIdle { app.client.action(6, Proto().number(1, id)) }
        ui.waitUntil(5000) { id !in app.client.state.value.channels }
    }

    @Test
    fun notificationControlsWorkWithActivityInBackground() {
        connect()
        val currentApp = app
        val manager = app.getSystemService(NotificationManager::class.java)
        ui.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        fun press(title: String) {
            ui.waitUntil(5000) {
                manager.activeNotifications.any { notice ->
                    notice.id == 1 &&
                        notice.notification.actions?.any { it.title.toString() == title } == true
                }
            }
            manager.activeNotifications
                .first { it.id == 1 }
                .notification
                .actions
                .first { it.title.toString() == title }
                .actionIntent
                .send()
        }
        press("Mute")
        ui.waitUntil(5000) { currentApp.client.state.value.self?.selfMute == true }
        press("Deafen")
        ui.waitUntil(5000) { currentApp.client.state.value.self?.selfDeaf == true }
        press("Disconnect")
        ui.waitUntil(5000) { currentApp.client.state.value.status == "disconnected" }
        ui.waitUntil(5000) { manager.activeNotifications.none { it.id == 1 } }
    }
}
