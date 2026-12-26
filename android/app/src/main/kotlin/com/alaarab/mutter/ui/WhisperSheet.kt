package com.alaarab.mutter.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.alaarab.mutter.MutterApplication
import com.alaarab.mutter.data.*
import com.alaarab.mutter.protocol.canHear

@Composable
fun WhisperSheet(app: MutterApplication, state: SessionState, dismiss: () -> Unit) {
    var held by remember { mutableStateOf(false) }
    val transmitting by app.audio.transmitting.collectAsStateWithLifecycle()
    val whispering = held && transmitting
    var selected by remember { mutableStateOf(emptySet<Recipient>()) }
    var channel by rememberSaveable { mutableStateOf<Int?>(null) }
    var channelName by rememberSaveable { mutableStateOf("") }
    var children by rememberSaveable { mutableStateOf(false) }
    var targetMode by rememberSaveable { mutableStateOf("people") }
    val people = state.users.values.filter { it.session != state.me }.sortedBy { it.name }
    val target =
        if (targetMode == "people") WhisperTarget(recipients = selected)
        else WhisperTarget(channel = channel, channelName = channelName, children = children)
    val enabled = state.canHear(target)
    val canStart by rememberUpdatedState(enabled)
    fun hold(holding: Boolean) {
        held = holding
        app.audio.whisperHeld = holding
    }
    LaunchedEffect(target) { hold(false) }
    // Someone who leaves or comes back must not end a whisper that is held: the rest of the
    // sentence would go to the whole channel.
    val hearing = people.filter { user -> selected.any { it.matches(user) } }.map { it.session }
    LaunchedEffect(target, hearing, enabled) { app.client.whisper(target) }
    DisposableEffect(Unit) { onDispose { app.audio.whisperHeld = false } }
    LazyColumn(
        Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 32.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Hint("Choose who hears you.")
        }
        item {
            ChoiceRow(listOf("people" to "People", "channel" to "Channel"), targetMode) {
                targetMode = it
            }
        }
        if (targetMode == "people")
            items(people) { user ->
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    UserAvatar(user)
                    ToggleRow(
                        user.name,
                        selected.any { it.matches(user) },
                        { checked ->
                            val others = selected.filterNot { it.name == user.name }.toSet()
                            selected = if (checked) others + user.recipient else others
                        },
                    )
                }
            }
        else {
            items(state.channels.values.sortedBy { it.name }) { item ->
                Row(
                    Modifier.fillMaxWidth()
                        .selectable(
                            channel == item.id && item.goesBy(channelName),
                            role = Role.RadioButton,
                            onClick = {
                                channel = item.id
                                channelName = item.name
                            },
                        ),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RadioButton(
                        channel == item.id && item.goesBy(channelName),
                        null,
                        Modifier.size(48.dp),
                    )
                    Text(item.name)
                }
            }
            item { ToggleRow("Include subchannels", children, { children = it }) }
        }
        // Without its own key the button is made anew when someone above it leaves, which ends
        // the hold.
        item(key = "hold") {
            Box(
                Modifier.fillMaxWidth()
                    .height(64.dp)
                    .background(
                        if (enabled) LocalPalette.current.whisper
                        else LocalPalette.current.elevated,
                        MaterialTheme.shapes.medium,
                    )
                    .semantics {
                        role = Role.Button
                        contentDescription = "Hold to whisper"
                        stateDescription =
                            if (whispering) "Whispering"
                            else if (enabled) "Ready" else "Choose a target"
                        if (!enabled && !held) disabled()
                        onClick("Toggle whispering") {
                            val canToggle = canStart || held
                            if (canToggle) hold(!held)
                            canToggle
                        }
                    }
                    .pointerInput(Unit) { detectHold { if (canStart || !it) hold(it) } },
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    if (whispering) "Whispering" else "Hold to whisper",
                    color =
                        if (enabled) LocalPalette.current["onStatus"]
                        else LocalPalette.current.muted,
                    style = MaterialTheme.typography.labelLarge,
                )
            }
        }
    }
}
