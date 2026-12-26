package com.alaarab.mutter.ui

import android.os.Bundle
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.alaarab.mutter.MutterApplication
import com.alaarab.mutter.data.*
import kotlinx.coroutines.launch

internal const val MAX_SAVED_FIELD = 8192

class EditorSecrets : ViewModel() {
    class Fields(server: Server, lost: Boolean, saved: Bundle?) {
        val name = TextFieldState(saved?.getString("name", "") ?: server.name)
        val host = TextFieldState(saved?.getString("host", "") ?: server.host)
        val port = TextFieldState(saved?.getString("port", "") ?: server.port.toString())
        val username = TextFieldState(saved?.getString("username", "") ?: server.username)
        val password = TextFieldState(if (lost) "" else server.password)
        val tokens = TextFieldState(if (lost) "" else server.tokens.joinToString(", "))
        var needsReview by mutableStateOf(lost)
    }

    private var edit: String? = null
    private var fields: Fields? = null

    fun open(id: String, server: Server, lost: Boolean, saved: Bundle? = null): Fields {
        if (id == edit) fields?.let { return it }
        edit = id
        return Fields(server, lost, saved).also { fields = it }
    }

    fun saver(id: String, server: Server) = Saver<Fields, Bundle>(
        save = { fields ->
            Bundle().apply {
                fun saveField(key: String, field: TextFieldState) {
                    if (field.text.length <= MAX_SAVED_FIELD) putString(key, field.text.toString())
                    else putBoolean("review", true)
                }
                saveField("name", fields.name)
                saveField("host", fields.host)
                saveField("port", fields.port)
                saveField("username", fields.username)
                if (
                    getBoolean("review") ||
                        fields.needsReview ||
                        !server.host.equals(getString("host")?.trim(), ignoreCase = true) ||
                        getString("port")?.trim()?.toIntOrNull() != server.port ||
                        getString("username") != server.username ||
                        !fields.password.text.contentEquals(server.password) ||
                        !fields.tokens.text.contentEquals(server.tokens.joinToString(", "))
                ) putBoolean("review", true)
            }
        },
        restore = { open(id, server, it.getBoolean("review"), it) },
    )

    fun close(id: String) {
        if (id == edit) fields = null
    }
}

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
    val activity = requireNotNull(LocalActivity.current)
    val edit = rememberSaveable { java.util.UUID.randomUUID().toString() }
    val secrets = remember(activity) {
        ViewModelProvider(activity as ViewModelStoreOwner)[EditorSecrets::class.java]
    }
    val fields = rememberSaveable(saver = secrets.saver(edit, server)) {
        secrets.open(edit, server, false)
    }
    DisposableEffect(edit) {
        onDispose { if (!activity.isChangingConfigurations) secrets.close(edit) }
    }
    val name = fields.name
    val host = fields.host
    val port = fields.port
    val username = fields.username
    val password = fields.password
    val tokens = fields.tokens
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
        if (fields.needsReview) return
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
    if (fields.needsReview) {
        AlertDialog(
            onDismissRequest = onDismiss,
            title = { Text("Review this login") },
            text = { Text("Check the server details. The password, access tokens and any oversized fields were cleared. Enter them again if needed.") },
            confirmButton = { TextButton(onClick = { fields.needsReview = false }) { Text("Review") } },
            dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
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
