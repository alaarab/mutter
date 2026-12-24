package com.alaarab.mutter.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.alaarab.mutter.MutterApplication
import com.alaarab.mutter.data.*
import kotlinx.coroutines.launch

// The error follows the three labelled cards.
private const val ERROR_ITEM = 6

@Composable
fun ServerEditor(
    server: Server,
    app: MutterApplication,
    onSave: (Server) -> Unit,
    onConnect: (Server) -> Unit,
    onDelete: () -> Unit,
    onDismiss: () -> Unit,
) = key(server.id) {
    val name = rememberTextFieldState(server.name)
    val host = rememberTextFieldState(server.host)
    val port = rememberTextFieldState(server.port.toString())
    val username = rememberTextFieldState(server.username)
    val password = remember { TextFieldState(server.password) }
    val tokens = remember { TextFieldState(server.tokens.joinToString(", ")) }
    var identity by rememberSaveable { mutableStateOf(server.identity) }
    var error by remember { mutableStateOf<String?>(null) }
    var deleting by remember { mutableStateOf(false) }
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val servers by app.store.servers.collectAsStateWithLifecycle()
    val identities by app.store.identities.collectAsStateWithLifecycle()
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    fun submit(action: (Server) -> Unit) {
        focus.clearFocus()
        keyboard?.hide()
        val edited =
            server.withLogin(
                host.text.toString(),
                port.text.toString(),
                username.text.toString(),
            )
        if (edited == null) {
            error = "Enter a host name, a port from 1–65535, and your username."
            scope.launch { list.animateScrollToItem(ERROR_ITEM) }
            return
        }
        action(
            edited.copy(
                name = name.text.toString().trim(),
                password = password.text.toString(),
                tokens =
                    tokens.text.toString().split(',').map { it.trim() }.filter { it.isNotEmpty() },
                identity = identity,
            )
        )
    }
    Column(Modifier.fillMaxWidth()) {
        SheetHeader(
            if (servers.any { it.id == server.id }) "Edit server" else "Add server",
            actionLabel = "Save",
            cancel = onDismiss,
        ) {
            submit(onSave)
        }
        LazyColumn(
            Modifier.fillMaxWidth().weight(1f, fill = false).imePadding(),
            state = list,
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 32.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item { SectionLabel("Server") }
            item {
                AppCard(Modifier.fillMaxWidth()) {
                    FormField(name, "Name")
                    SectionDivider()
                    FormField(host, "Address", keyboardType = KeyboardType.Uri)
                    SectionDivider()
                    FormField(port, "Port", keyboardType = KeyboardType.Number)
                }
            }
            item { SectionLabel("You") }
            item {
                AppCard(Modifier.fillMaxWidth()) {
                    FormField(username, "Username")
                    SectionDivider()
                    FormField(password, "Password (optional)", secret = true)
                    SectionDivider()
                    Text("Certificate", style = MaterialTheme.typography.bodyLarge)
                    ChoiceRow(
                        listOf("default" to "Default") +
                            identities.filter { it.id != "default" }.map { it.id to it.name },
                        identity,
                    ) {
                        identity = it
                    }
                }
                Hint(
                    "A certificate lets servers recognise you across sessions. Manage them in Settings."
                )
            }
            item { SectionLabel("Access") }
            item {
                AppCard(Modifier.fillMaxWidth()) {
                    FormField(tokens, "Access tokens (comma separated)")
                }
                Hint("Tokens unlock channels that are restricted by the server admin.")
            }
            error?.let { item { Text(it, color = LocalPalette.current.danger) } }
            item {
                TextButton({ submit(onConnect) }, Modifier.fillMaxWidth()) {
                    Text("Save & connect")
                }
            }
            if (servers.any { it.id == server.id })
                item {
                    TextButton({ deleting = true }) {
                        Text("Delete server", color = LocalPalette.current.danger)
                    }
                }
        }
    }
    if (deleting)
        AlertDialog(
            onDismissRequest = { deleting = false },
            title = { Text("Delete this saved server?") },
            text = { Text(server.name.ifBlank { server.host }) },
            confirmButton = { TextButton(onDelete) { Text("Delete") } },
            dismissButton = { TextButton({ deleting = false }) { Text("Cancel") } },
        )
}
