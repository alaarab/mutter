package com.alaarab.mutter

import androidx.activity.ComponentActivity
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.saveable.SaveableStateRegistry
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import com.alaarab.mutter.data.*
import com.alaarab.mutter.ui.ChatScreen
import com.alaarab.mutter.ui.MutterTheme
import com.alaarab.mutter.ui.recipientSaver
import org.junit.Rule
import org.junit.Test

class ChatRestorationTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun aNameOnlyPrivateDraftRequiresReselection() {
        val app = ui.activity.application as MutterApplication
        val peer = User(7, name = "Peer", registered = 42, arrival = 1)
        var state by mutableStateOf(SessionState("connected", me = 1, users = mapOf(7 to peer)))
        var registry by mutableStateOf<SaveableStateRegistry?>(SaveableStateRegistry(null) { true })
        ui.setContent {
            MutterTheme(Settings()) {
                registry?.let {
                    CompositionLocalProvider(LocalSaveableStateRegistry provides it) {
                        var direct by rememberSaveable(stateSaver = recipientSaver) {
                            mutableStateOf<Recipient?>(null)
                        }
                        ChatScreen(app, state, direct, { direct = null }, { direct = it }, {})
                    }
                }
            }
        }
        ui.onNode(hasContentDescription("Send to ", substring = true)).performClick()
        ui.onNodeWithText("Peer").performClick()
        ui.onNode(hasSetTextAction()).performTextInput("private draft")
        ui.onNodeWithContentDescription("Send message").assertIsEnabled()
        val legacy = ui.runOnIdle {
            val saved = requireNotNull(registry).performSave()
            registry = null
            saved.mapValues { (_, values) ->
                values.map { value ->
                    val list = (value as? MutableState<*>)?.value as? List<*>
                    if (list?.firstOrNull() == "Peer") mutableStateOf<String?>("Peer") else value
                }
            }
        }
        ui.runOnIdle { registry = SaveableStateRegistry(legacy) { true } }
        ui.onNodeWithText("private draft").assertExists()
        ui.onNodeWithContentDescription("Send message").assertIsNotEnabled()
        ui.onNodeWithContentDescription("Attach photo").assertIsNotEnabled()
        ui.onNodeWithContentDescription("Send to Recipient left").performClick()
        ui.onNodeWithText("Peer").performClick()
        ui.onNodeWithContentDescription("Send message").assertIsEnabled()
        ui.onNodeWithText("private draft").assertExists()
        ui.runOnIdle {
            val other = User(8, name = "Peer", registered = 43, arrival = 2)
            state = state.copy(users = mapOf(8 to other, 7 to peer.copy(name = "Alicia")))
        }
        ui.onNodeWithContentDescription("Send to Alicia").assertExists()
        ui.onNodeWithContentDescription("Send message").assertIsEnabled()
        ui.onNodeWithContentDescription("Attach photo").assertIsEnabled()
    }
}
