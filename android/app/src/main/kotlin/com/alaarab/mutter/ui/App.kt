@file:OptIn(
    androidx.compose.material3.ExperimentalMaterial3Api::class,
    androidx.compose.foundation.layout.ExperimentalLayoutApi::class,
)

package com.alaarab.mutter.ui

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CornerSize
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Tag
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.alaarab.mutter.MutterApplication
import com.alaarab.mutter.data.*
import com.alaarab.mutter.protocol.Proto
import java.util.UUID

@Composable
fun MutterApp(app: MutterApplication, deepLink: Server? = null, consumed: () -> Unit = {}) {
    val settings by app.store.settings.collectAsStateWithLifecycle()
    val session by app.client.state.collectAsStateWithLifecycle()
    val servers by app.store.servers.collectAsStateWithLifecycle()
    val transmitting by app.audio.transmitting.collectAsStateWithLifecycle()
    val flagsUnsaved by app.client.flagsUnsaved.collectAsStateWithLifecycle()
    val recoveryNotice by app.store.recoveryNotice.collectAsStateWithLifecycle()
    val context = LocalContext.current
    var page by rememberSaveable { mutableStateOf("servers") }
    var previousStatus by rememberSaveable { mutableStateOf("disconnected") }
    var shownCall by rememberSaveable { mutableLongStateOf(0) }
    val savedPages = rememberSaveableStateHolder()
    var sheet by rememberSaveable { mutableStateOf<String?>(null) }

    val draftSaver =
        listSaver<Server, Any?>(
            save = {
                listOf(
                    it.id,
                    it.name.takeIf { value -> value.length <= MAX_SAVED_FIELD },
                    it.host.takeIf { value -> value.length <= MAX_SAVED_FIELD },
                    it.port,
                    it.username.takeIf { value -> value.length <= MAX_SAVED_FIELD },
                    it.identity,
                    it.favorite,
                    it.lastUsed,
                )
            },
            restore = { saved ->
                val original =
                    app.store.servers.value.firstOrNull { it.id == saved[0] }
                        ?: Server(id = saved[0] as String)
                original.copy(
                    name = saved[1] as String? ?: original.name,
                    host = saved[2] as String? ?: original.host,
                    port = saved[3] as Int,
                    username = saved[4] as String? ?: original.username,
                    identity = saved[5] as String,
                    favorite = saved[6] as Boolean,
                    lastUsed = saved[7] as Long,
                )
            },
        )
    var draft by rememberSaveable(stateSaver = draftSaver) { mutableStateOf(Server()) }
    var user by remember { mutableStateOf<User?>(null) }
    var channel by rememberSaveable { mutableStateOf<Int?>(null) }
    var requestedRecipient by rememberSaveable(session.server?.id, stateSaver = recipientSaver) {
        mutableStateOf<Recipient?>(null)
    }
    var pendingServer by rememberSaveable { mutableStateOf<String?>(null) }
    val permission =
        rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
            if (
                Build.VERSION.SDK_INT >= 37 &&
                    result[Manifest.permission.ACCESS_LOCAL_NETWORK] == false
            ) {
                Toast.makeText(
                    context,
                    "Nearby devices permission is needed for local servers and screen sharing on your network.",
                    Toast.LENGTH_LONG,
                ).show()
            }
            app.store.servers.value
                .find { it.id == pendingServer }
                ?.let { app.saving { app.connect(it) } }
            pendingServer = null
        }

    fun showUser(selected: User) {
        user = selected
        sheet = "user"
        app.client.action(20, Proto().number(1, selected.channel))
    }
    fun connect(server: Server) {
        val permissions = buildList {
            if (
                Build.VERSION.SDK_INT >= 37 &&
                    context.checkSelfPermission(Manifest.permission.ACCESS_LOCAL_NETWORK) !=
                        PackageManager.PERMISSION_GRANTED
            ) add(Manifest.permission.ACCESS_LOCAL_NETWORK)
            if (
                context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
                    PackageManager.PERMISSION_GRANTED
            )
                add(Manifest.permission.RECORD_AUDIO)
            if (
                Build.VERSION.SDK_INT >= 33 &&
                    context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
                        PackageManager.PERMISSION_GRANTED
            )
                add(Manifest.permission.POST_NOTIFICATIONS)
            if (
                Build.VERSION.SDK_INT >= 31 &&
                    context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) !=
                        PackageManager.PERMISSION_GRANTED
            )
                add(Manifest.permission.BLUETOOTH_CONNECT)
        }
        app.saving {
            if (permissions.isEmpty()) app.connect(server)
            else {
                // Kept by id, so recreating the activity under the prompt does not lose the server.
                app.store.saveServer(server)
                pendingServer = server.id
                permission.launch(permissions.toTypedArray())
            }
        }
    }
    LaunchedEffect(deepLink) {
        if (deepLink != null) {
            draft = deepLink.copy(username = deepLink.username.ifBlank { settings.defaultUsername })
            sheet = "server"
            consumed()
        }
    }
    LaunchedEffect(session.status) {
        // A reconnect is the same call, and leaves you on the page you chose.
        if (session.connected && shownCall != app.client.generation) {
            shownCall = app.client.generation
            if (page == "servers") page = "channels"
        }
        // A restarted app counts its calls from the beginning again.
        if (session.status == "disconnected") shownCall = 0
        if (session.status == "disconnected" && previousStatus != "disconnected") {
            page = "servers"
            if (sheet in listOf("user", "channel", "whisper")) sheet = null
        }
        previousStatus = session.status
    }
    LaunchedEffect(page, sheet, session.messages.lastOrNull()?.id) {
        if (page == "chat" && sheet == null) app.client.markMessagesRead()
    }
    DisposableEffect(settings.keepAwake, session.connected) {
        val window = (context as? Activity)?.window
        if (settings.keepAwake && session.connected)
            window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        onDispose { window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
    }
    BackHandler(sheet == null && page != "servers") { page = "servers" }
    MutterTheme(settings) {
        val p = LocalPalette.current
        val motion = LocalCatalog.current
        val keyboardVisible = WindowInsets.isImeVisible
        val compactContent = keyboardVisible && windowSizeDp().height < 500.dp
        Scaffold(
            modifier = Modifier.imePadding(),
            containerColor = p.background,
            bottomBar = {
                if (session.connected && page != "servers" && !keyboardVisible)
                    Column(
                        Modifier.navigationBarsPadding()
                            .background(
                                Brush.linearGradient(listOf(p["surfaceHighlight"], p.surface))
                            )
                    ) {
                        if (!session.mediaReady) {
                            val channel = session.channel
                            if (session.restoring != null || channel == null) {
                                Text("Media paused while returning to your channel")
                            } else {
                                TextButton(onClick = { app.client.resumeMedia(channel) }) {
                                    Text("Resume voice and sharing in ${channel.name}")
                                }
                            }
                        }
                        SectionDivider()
                        VoiceControls(
                            app,
                            session,
                            whisper = { sheet = "whisper" },
                            settings = { sheet = "settings" },
                        )
                        SessionNavigation(page, session.unread) {
                            page = it
                        }
                    }
            },
        ) { padding ->
            Column(
                Modifier.fillMaxSize()
                    .padding(padding)
                    .consumeWindowInsets(padding)
                    .background(
                        if (page in listOf("servers", "info")) ambientBrush()
                        else SolidColor(p.background)
                    )
            ) {
                if (!compactContent) {
                    if (page == "servers")
                        HomeToolbar(
                            settings = { sheet = "settings" },
                            browse = { sheet = "directory" },
                            add = {
                                draft = Server(username = settings.defaultUsername)
                                sheet = "server"
                            },
                        )
                    else SessionHeader(session) { page = "servers" }
                }
                if (flagsUnsaved) {
                    TextButton(onClick = app.client::retrySavingFlags) {
                        Text("Mute settings not saved. Your mic may open after restart. Tap to retry.",
                            color = p.danger)
                    }
                }
                if (page != "servers") ShareBanner(app, session)

                AnimatedContent(
                    page,
                    Modifier.weight(1f),
                    transitionSpec = {
                        (fadeIn(tween(motion.panel)) +
                            androidx.compose.animation.slideInVertically(
                                tween(motion.panel, easing = motion.easing)
                            ) {
                                it / 40
                            }) togetherWith fadeOut(tween(motion.fast))
                    },
                    label = "page",
                ) { current ->
                    savedPages.SaveableStateProvider(
                        when (current) {
                            "servers" -> current
                            "chat" -> session.server?.let { "chat ${it.id} ${it.host}:${it.port} ${it.identity} ${it.username}" } ?: current
                            else -> "$current ${session.server?.id}"
                        }
                    ) {
                        when (current) {
                            "info" -> ServerInfo(app, session)
                            "servers" ->
                                HomeScreen(
                                    servers,
                                    session,
                                    onConnect = {
                                        if (session.inCall && it.joinsLike(session.server)) {
                                            app.client.networkReturned()
                                            page = "channels"
                                        } else connect(it)
                                    },
                                    onEdit = {
                                        draft = it
                                        sheet = "server"
                                    },
                                    onAdd = {
                                        draft = Server(username = settings.defaultUsername)
                                        sheet = "server"
                                    },
                                    onBrowse = { sheet = "directory" },
                                    onSession = { page = "channels" },
                                    onFavorite = {
                                        app.saving {
                                            app.store.saveServer(it.copy(favorite = !it.favorite))
                                        }
                                    },
                                )
                            "channels" ->
                                ChannelsScreen(
                                    session,
                                    settings.hideEmpty,
                                    transmitting,
                                    onHideEmpty = {
                                        app.saving {
                                            app.store.updateSettings {
                                                it.copy(hideEmpty = !it.hideEmpty)
                                            }
                                        }
                                    },
                                    onJoin = app.client::join,
                                    onUser = { session.users[it]?.let(::showUser) },
                                    onChannel = {
                                        channel = it
                                        app.client.action(20, Proto().number(1, it))
                                        sheet = "channel"
                                    },
                                )
                            "chat" -> {
                                // The destination belongs to the same saved page as the draft.
                                var direct by rememberSaveable(stateSaver = recipientSaver) {
                                    mutableStateOf<Recipient?>(null)
                                }
                                requestedRecipient?.let { recipient ->
                                    LaunchedEffect(recipient) {
                                        direct = recipient
                                        requestedRecipient = null
                                    }
                                }
                                ChatScreen(
                                    app,
                                    session,
                                    direct,
                                    onDirectClose = { direct = null },
                                    onDirect = { direct = it },
                                    onUser = ::showUser,
                                )
                            }
                        }
                    }
                }
                if (!session.connected && session.status != "disconnected") {
                    Row(
                        Modifier.fillMaxWidth().padding(16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        Text(
                            session.status.replaceFirstChar { it.uppercase() } + "…",
                            Modifier.weight(1f),
                        )
                        TextButton(onClick = app::disconnect) { Text("Cancel") }
                    }
                }
            }
        }
        if (sheet != null)
            ModalBottomSheet(
                onDismissRequest = { sheet = null },
                sheetState =
                    rememberBottomSheetState(
                        initialValue = SheetValue.Hidden,
                        enabledValues =
                            if (sheet in listOf("user", "channel", "whisper"))
                                setOf(SheetValue.Hidden, SheetValue.PartiallyExpanded, SheetValue.Expanded)
                            else setOf(SheetValue.Hidden, SheetValue.Expanded),
                    ),
                containerColor = p.background,
                tonalElevation = 0.dp,
                shape =
                    MaterialTheme.shapes.extraLarge.copy(
                        bottomStart = CornerSize(0.dp),
                        bottomEnd = CornerSize(0.dp),
                    ),
                dragHandle = {
                    if (
                        !(WindowInsets.isImeVisible &&
                            windowSizeDp().height < 500.dp)
                    )
                        BottomSheetDefaults.DragHandle(
                            modifier = Modifier.testTag("sheetHandle"),
                            color = p.muted.copy(alpha = .45f),
                        )
                },
            ) {
                SheetSystemBars()
                Column(Modifier.fillMaxWidth().background(ambientBrush())) {
                    if (sheet !in listOf("settings", "server"))
                        SheetHeader(
                            when (sheet) {
                                "directory" -> "Public servers"
                                "channel" -> "Channel"
                                "whisper" -> "Whisper or shout"
                                else -> ""
                            }
                        ) {
                            sheet = null
                        }
                    when (sheet) {
                        "server" ->
                            ServerEditor(
                                draft,
                                app,
                                onSave = {
                                    app.saving {
                                        app.store.saveServer(it)
                                        sheet = null
                                    }
                                },
                                onConnect = {
                                    sheet = null
                                    connect(it)
                                },
                                onDelete = {
                                    app.saving {
                                        app.store.deleteServer(draft.id)
                                        sheet = null
                                    }
                                },
                                onDismiss = { sheet = null },
                            )
                        "settings" -> SettingsScreen(app, settings) { sheet = null }
                        "directory" ->
                            DirectoryScreen {
                                // A nearby server is listed by its address. Saving it under that
                                // id again would replace the entry with its password and settings.
                                draft =
                                    it.copy(
                                        id = UUID.randomUUID().toString(),
                                        username = settings.defaultUsername,
                                    )
                                sheet = "server"
                            }
                        "user" -> {
                            val selected = session.currentUser(user)
                            if (selected == null) {
                                LaunchedEffect(Unit) { sheet = null }
                            } else key(selected.arrival) {
                                UserSheet(
                                    app,
                                    session,
                                    selected,
                                    message = {
                                        requestedRecipient = selected.recipient
                                        page = "chat"
                                        sheet = null
                                    },
                                    dismiss = { sheet = null },
                                )
                            }
                        }
                        "channel" -> {
                            val selected = session.channels[channel]
                            if (selected == null)
                                EmptyState(
                                    Icons.Rounded.Tag,
                                    "Channel removed",
                                    "This channel no longer exists.",
                                )
                            else ChannelSheet(app, session, selected) { sheet = null }
                        }
                        "whisper" -> WhisperSheet(app, session) { sheet = null }
                    }
                }
            }
        ShareDialog(app, session)
        session.certificate?.let { CertificateDialog(it, app.client::answerTrust) }
        session.error?.let { error ->
            AlertDialog(
                onDismissRequest = app.client::dismissError,
                title = { Text("Mutter") },
                text = { Text(error) },
                confirmButton = { TextButton(onClick = app.client::dismissError) { Text("OK") } },
            )
        }
        recoveryNotice?.let { notice ->
            AlertDialog(
                onDismissRequest = { if (!app.store.readOnly) app.store.dismissRecoveryNotice() },
                title = { Text(if (app.store.readOnly) "Saved data unavailable" else "Saved data reset") },
                text = { Text(notice) },
                confirmButton = {
                    if (app.store.readOnly)
                        TextButton(onClick = app.client::retryStorage) { Text("Retry") }
                    else TextButton(onClick = app.store::dismissRecoveryNotice) { Text("OK") }
                },
                dismissButton = {
                    if (app.store.readOnly)
                        TextButton(onClick = app.store::startFresh) { Text("Start without saved data") }
                },
            )
        }
        session.userStats?.let { stats ->
            AlertDialog(
                onDismissRequest = app.client::dismissError,
                title = { Text("User information") },
                text = { Text(stats) },
                confirmButton = { TextButton(onClick = app.client::dismissError) { Text("Done") } },
            )
        }
    }
}
