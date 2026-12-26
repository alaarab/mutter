package com.alaarab.mutter

import android.app.Activity
import android.app.Instrumentation
import android.app.UiAutomation
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.net.Uri
import android.text.InputType
import android.view.KeyCharacterMap
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inspector.WindowInspector
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import com.alaarab.mutter.data.Server
import com.alaarab.mutter.data.Settings
import java.io.File
import java.security.KeyStore
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test

/** Types the way keyboards do: key events, and an input method that composes words. */
class TextFieldsTest {
    @get:Rule val ui = createAndroidComposeRule<MainActivity>()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app
        get() = ui.activity.application as MutterApplication

    private val host
        get() = InstrumentationRegistry.getArguments().getString("mumbleHost") ?: "10.0.2.2"

    private lateinit var original: Settings
    private var identities = emptySet<String>()

    @Before
    fun setup() {
        grantCallPermissions()
        original = app.store.settings.value
        identities = app.store.identities.value.map { it.id }.toSet()
        ui.runOnIdle { app.disconnect() }
    }

    @After
    fun cleanup() {
        instrumentation.uiAutomation.setRotation(UiAutomation.ROTATION_FREEZE_0)
        ui.runOnIdle {
            app.disconnect()
            app.forgetTestServers(host)
            app.store.servers.value.filter { it.name == SERVER }.forEach { app.store.deleteServer(it.id) }
            app.store.identities.value
                .filter { it.id !in identities && it.id != "default" }
                .forEach { app.store.deleteIdentity(it.id) }
            app.store.saveSettings(original)
        }
        instrumentation.uiAutomation.setRotation(UiAutomation.ROTATION_UNFREEZE)
    }

    private fun scrollTo(matcher: SemanticsMatcher): SemanticsNodeInteraction {
        ui.onAllNodes(hasScrollToNodeAction()).onLast().performScrollToNode(matcher)
        return ui.onAllNodes(matcher).onLast().performScrollTo()
    }

    private fun rotate(landscape: Boolean) {
        instrumentation.uiAutomation.setRotation(
            if (landscape) UiAutomation.ROTATION_FREEZE_90 else UiAutomation.ROTATION_FREEZE_0
        )
        val wanted =
            if (landscape) Configuration.ORIENTATION_LANDSCAPE else Configuration.ORIENTATION_PORTRAIT
        ui.waitUntil(10000) { ui.activity.resources.configuration.orientation == wanted }
        ui.waitForIdle()
    }

    private fun SemanticsNodeInteraction.shown() =
        fetchSemanticsNode().config[SemanticsProperties.EditableText].text

    /** The connection an input method gets for the focused field. */
    private fun ime(info: EditorInfo = EditorInfo()): InputConnection {
        var connection: InputConnection? = null
        ui.waitUntil(5000) {
            ui.runOnUiThread {
                connection =
                    WindowInspector.getGlobalWindowViews().firstOrNull { it.hasWindowFocus() }
                        ?.findFocus()?.onCreateInputConnection(info)
            }
            connection != null
        }
        return connection!!
    }

    /**
     * Hands key presses to the focused window. Not through the phone's keyboard app: after this
     * much fast typing it is seconds behind and writes into a connection that a sent message has
     * already closed, so Android drops the letters before the app could see them.
     */
    private fun pressKeys(text: String) {
        val keys = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD).getEvents(text.toCharArray())
        assertNotNull("No keys for this text", keys)
        ime()
        ui.runOnUiThread {
            val window = WindowInspector.getGlobalWindowViews().first { it.hasWindowFocus() }
            keys.forEach { window.dispatchKeyEvent(it) }
        }
        ui.waitForIdle()
    }

    /** Composes every word letter by letter without waiting for the screen in between. */
    private fun InputConnection.swiftly(text: String) =
        ui.runOnUiThread {
            val words = text.split(' ')
            words.forEachIndexed { index, word ->
                for (end in 1..word.length) setComposingText(word.take(end), 1)
                commitText(if (index == words.lastIndex) word else "$word ", 1)
            }
        }

    private fun connect() {
        ui.runOnIdle {
            app.forgetTestServers(host)
            app.connect(
                Server(id = "android-test-64740", name = "Typing", host = host, port = 64740, username = "Typist")
            )
        }
        ui.waitUntil(15000) { app.client.state.value.certificate != null }
        ui.runOnIdle { app.client.answerTrust(true) }
        ui.waitUntil(15000) { app.client.state.value.connected }
        ui.onNodeWithTag("tab-chat").performClick()
    }

    private fun sent() = app.client.state.value.messages.filter { it.own }.map { it.html }

    @Test
    fun fastTypingSendsEveryLetterAndLeavesAnEmptyField() {
        connect()
        val field = ui.onNode(hasSetTextAction())
        field.performClick()
        val expected = mutableListOf<String>()
        repeat(6) { round ->
            ui.waitUntil(5000) { app.client.textAvailable }
            val text = "round $round zebra quick lazy foxes jump over eleven sleeping hounds"
            ime().swiftly(text)
            // Half by the arrow, half by the keyboard's own Send.
            if (round % 2 == 0) ui.onNodeWithContentDescription("Send message").performClick()
            else ime().let { keyboard ->
                ui.runOnUiThread { keyboard.performEditorAction(EditorInfo.IME_ACTION_SEND) }
            }
            expected += text
            ui.waitUntil(5000) { sent().size == expected.size }
            assertEquals("", field.shown())
        }
        assertEquals(expected, sent())

        // A word still being composed is sent too, and does not come back afterwards.
        ui.waitUntil(5000) { app.client.textAvailable }
        ime().let { keyboard -> ui.runOnUiThread { keyboard.setComposingText("unfinished", 1) } }
        ui.onNodeWithContentDescription("Send message").performClick()
        ui.waitUntil(5000) { sent().last() == "unfinished" }
        assertEquals("", field.shown())
        ime().let { keyboard -> ui.runOnUiThread { keyboard.finishComposingText() } }
        ui.waitForIdle()
        assertEquals("", field.shown())

        // Plain key events, as from a hardware keyboard.
        ui.waitUntil(5000) { app.client.textAvailable }
        pressKeys("the quick brown fox 0123456789")
        ui.waitForIdle()
        assertEquals("the quick brown fox 0123456789", field.shown())
        ui.onNodeWithContentDescription("Send message").performClick()
        ui.waitUntil(5000) { sent().last() == "the quick brown fox 0123456789" }
        assertEquals("", field.shown())
    }

    @Test
    fun turningThePhoneKeepsTheDraftAndTheCursor() {
        connect()
        ui.onNode(hasSetTextAction()).performClick()
        ime().swiftly("first half")
        rotate(landscape = true)
        ui.onNode(hasSetTextAction()).assertTextContains("first half")
        ui.onNode(hasSetTextAction()).performClick()
        ui.onNode(hasSetTextAction()).performTextInputSelection(androidx.compose.ui.text.TextRange(10))
        ime().swiftly(" and more")
        ui.onNode(hasSetTextAction()).assertTextContains("first half and more")
        rotate(landscape = false)
        ui.onNode(hasSetTextAction()).assertTextContains("first half and more")
        ui.dismissKeyboard()
        ui.onNodeWithContentDescription("Send message").performClick()
        ui.waitUntil(5000) { sent().lastOrNull() == "first half and more" }
        assertEquals("", ui.onNode(hasSetTextAction()).shown())
        rotate(landscape = true)
        assertEquals("A sent message came back", "", ui.onNode(hasSetTextAction()).shown())
    }

    @Test
    fun serverPasswordIsHiddenAndSavedAsTyped() {
        val server = Server(name = SERVER, host = "example.invalid", username = "Typist")
        ui.runOnIdle { app.store.saveServer(server) }
        scrollTo(hasContentDescription("Options for $SERVER")).performClick()
        ui.onNodeWithText("Edit").performClick()
        val field = hasContentDescription("Password (optional)") and hasSetTextAction()
        scrollTo(field).performClick()
        assertKeyboardTreatsItAsAPassword()
        pressKeys(PASSWORD)
        ui.waitForIdle()
        assertHidden(ui.onNode(field), PASSWORD.length)
        rotate(landscape = true)
        assertHidden(scrollTo(field), PASSWORD.length)
        rotate(landscape = false)
        ui.onNodeWithText("Save").performClick()
        ui.waitUntil(5000) {
            app.store.servers.value.single { it.id == server.id }.password.isNotEmpty()
        }
        assertEquals(PASSWORD, app.store.servers.value.single { it.id == server.id }.password)
    }

    @Test
    fun settingsKeepUpWithFastTyping() {
        ui.runOnIdle { app.store.saveSettings(original.copy(turnUser = "", turnPassword = "")) }
        ui.onNodeWithContentDescription("Settings").performClick()
        scrollTo(hasText("Screen viewer")).performClick()
        val name = "relay-user-with-a-long-name-0123456789"
        scrollTo(hasText("TURN username") and hasSetTextAction()).performClick()
        pressKeys(name)
        assertEquals(name, ui.onNode(hasText("TURN username") and hasSetTextAction()).shown())
        ui.waitUntil(5000) { app.store.settings.value.turnUser == name }
        scrollTo(hasText("TURN password") and hasSetTextAction()).performClick()
        assertKeyboardTreatsItAsAPassword()
        pressKeys(PASSWORD)
        ui.waitUntil(5000) { app.store.settings.value.turnPassword == PASSWORD }
        assertHidden(ui.onNode(hasText("TURN password") and hasSetTextAction()), PASSWORD.length)
        assertEquals(name, app.store.settings.value.turnUser)
    }

    @Test
    fun certificatePasswordSurvivesRecreationOnlyWithItsViewModel() {
        ui.onNodeWithContentDescription("Settings").performClick()
        scrollTo(hasText("Certificates")).performClick()
        val secret = hasText("Certificate password") and hasSetTextAction()
        scrollTo(secret).performTextReplacement(PASSWORD)
        ui.activityRule.scenario.recreate()
        assertHidden(scrollTo(secret), PASSWORD.length)
        ui.runOnIdle { ui.activity.viewModelStore.clear() }
        ui.activityRule.scenario.recreate()
        assertEquals("", scrollTo(secret).shown())
    }

    @Test
    fun certificateImportTakesTheTypedPasswordEvenAfterTurningThePhone() {
        val file = protectedCertificate()
        val filter = IntentFilter(Intent.ACTION_OPEN_DOCUMENT).apply { addDataType("*/*") }
        val picked = Instrumentation.ActivityResult(
            Activity.RESULT_OK, Intent().setData(Uri.fromFile(file)),
        )
        val picker = instrumentation.addMonitor(filter, picked, true)
        try {
            ui.onNodeWithContentDescription("Settings").performClick()
            scrollTo(hasText("Certificates")).performClick()
            val name = hasText("Identity name") and hasSetTextAction()
            val secret = hasText("Certificate password") and hasSetTextAction()
            val before = app.store.identities.value.size

            scrollTo(name).performClick()
            pressKeys("Typed identity")
            assertEquals("Typed identity", ui.onNode(name).shown())
            scrollTo(secret).performClick()
            assertKeyboardTreatsItAsAPassword()
            pressKeys("wrong")
            scrollTo(hasText("Choose certificate file")).performClick()
            ui.waitUntil(5000) { picker.hits == 1 }
            ui.waitForIdle()
            ui.waitUntil(10000) {
                ui.onAllNodes(hasText("Choose certificate file") and isEnabled())
                    .fetchSemanticsNodes().isNotEmpty()
            }
            assertEquals("A wrong password imported something", before, app.store.identities.value.size)

            scrollTo(secret).performTextClearance()
            scrollTo(secret).performClick()
            pressKeys(PASSWORD)
            ui.waitForIdle()
            assertHidden(scrollTo(secret), PASSWORD.length)
            rotate(landscape = true)
            scrollTo(name).assertTextContains("Typed identity")
            assertHidden(scrollTo(secret), PASSWORD.length)
            rotate(landscape = false)

            scrollTo(hasText("Choose certificate file")).performClick()
            ui.waitUntil(10000) { app.store.identities.value.size == before + 1 }
            assertTrue(app.store.identities.value.any { it.name == "Typed identity" })
            ui.waitUntil(5000) { scrollTo(secret).shown().isEmpty() }
        } finally {
            instrumentation.removeMonitor(picker)
            file.delete()
        }
    }

    private fun assertHidden(field: SemanticsNodeInteraction, length: Int) {
        val node = field.fetchSemanticsNode()
        assertTrue("Not marked as a password", node.config.contains(SemanticsProperties.Password))
        assertEquals("Typed letters are missing", length, field.shown().length)
        ui.waitForIdle()
        val root = instrumentation.uiAutomation.rootInActiveWindow
        assertNotNull("No window to read", root)
        val exposed = root.withChildren().filter { it.text?.contains(PASSWORD) == true }.toList()
        assertTrue("Other apps can read the password", exposed.isEmpty())
    }

    private fun AccessibilityNodeInfo.withChildren(): Sequence<AccessibilityNodeInfo> = sequence {
        yield(this@withChildren)
        for (index in 0 until childCount) getChild(index)?.let { yieldAll(it.withChildren()) }
    }

    /** Anything but a password type lets the keyboard correct and learn what is typed. */
    private fun assertKeyboardTreatsItAsAPassword() {
        val info = EditorInfo()
        ime(info)
        assertEquals(
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD,
            info.inputType and (InputType.TYPE_MASK_CLASS or InputType.TYPE_MASK_VARIATION),
        )
        assertEquals(0, info.inputType and InputType.TYPE_TEXT_FLAG_AUTO_CORRECT)
    }

    private fun protectedCertificate(): File {
        app.identities.create("Source", "typing-source")
        val source = KeyStore.getInstance("PKCS12").apply {
            load(app.store.identity("typing-source")!!.inputStream(), charArrayOf())
        }
        val portable = KeyStore.getInstance("PKCS12").apply {
            load(null, null)
            setKeyEntry(
                "portable", source.getKey("mutter", charArrayOf()), PASSWORD.toCharArray(),
                source.getCertificateChain("mutter"),
            )
        }
        ui.runOnIdle { app.store.deleteIdentity("typing-source") }
        return File(app.cacheDir, "typing.p12").also { file ->
            file.outputStream().use { portable.store(it, PASSWORD.toCharArray()) }
        }
    }

    private companion object {
        const val SERVER = "Typing fields"
        const val PASSWORD = "Fast-Typed_pass 42!"
    }
}
