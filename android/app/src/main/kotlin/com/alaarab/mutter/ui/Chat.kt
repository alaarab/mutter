@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.alaarab.mutter.ui

import androidx.core.graphics.scale
import androidx.core.text.htmlEncode
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.graphics.PixelFormat
import android.graphics.PorterDuff
import android.net.Uri
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.alaarab.mutter.MutterApplication
import com.alaarab.mutter.data.Recipient
import com.alaarab.mutter.data.SessionState
import com.alaarab.mutter.data.User
import com.alaarab.mutter.data.readBounded
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// Android ends an app that saves more than about a megabyte, and the usual saver keeps the undo
// history too.
private val draftSaver =
    Saver<TextFieldState, String>(
        save = { it.text.take(50_000).toString() },
        restore = { TextFieldState(it) },
    )

internal val recipientSaver =
    Saver<Recipient?, Any>(
        save = { it?.run { arrayListOf(name, account, hash, arrival) } },
        restore = { saved ->
            if (saved is List<*> && saved.size == 4 && saved[0] is String &&
                saved[1] is Int && saved[2] is String && saved[3] is Long)
                Recipient(saved[0] as String, saved[1] as Int, saved[2] as String, saved[3] as Long)
            else Recipient(saved as? String ?: "", -1, "", 0)
        },
    )

@Composable
fun ChatScreen(
    app: MutterApplication,
    state: SessionState,
    direct: Recipient?,
    onDirectClose: () -> Unit,
    onDirect: (Recipient) -> Unit,
    onUser: (User) -> Unit,
) {
    val p = LocalPalette.current
    val landscape = windowSizeDp().height < 500.dp
    val compact = WindowInsets.isImeVisible && landscape
    val draft = rememberSaveable(saver = draftSaver) { TextFieldState() }
    var error by remember { mutableStateOf<String?>(null) }
    var processing by remember { mutableStateOf(false) }
    val person = direct?.let(state::resolve)
    val recipientLeft = state.connected && direct != null && person == null
    var draftChannel by rememberSaveable { mutableStateOf<Int?>(null) }
    var draftName by rememberSaveable { mutableStateOf<String?>(null) }
    fun pinChannel(nonempty: Boolean) {
        draftChannel = if (nonempty) state.self?.channel else null
        draftName = if (nonempty) state.channel?.name else null
    }
    val channelGone = direct == null && draft.text.isNotEmpty() &&
        state.channels[draftChannel]?.goesBy(draftName) != true
    val canSend = draft.text.isNotBlank() && state.connected && !recipientLeft && !channelGone
    fun send() {
        val text = draft.text.toString().trim()
        if (text.isEmpty() || recipientLeft || channelGone) return
        val html = text.htmlEncode().replace("\n", "<br>")
        if (!fitsTextLimit(html, state.maxText))
            error = "This message is longer than the server allows."
        else {
            error = app.client.sendText(html, direct, draftChannel, draftName, state.server)
            if (error == null) {
                draft.clearText()
                pinChannel(false)
            }
        }
    }
    val scope = rememberCoroutineScope()
    val messages = state.messages
    var destinations by remember { mutableStateOf(false) }
    val list = rememberLazyListState(messages.lastIndex.coerceAtLeast(0))
    // Where the photo is meant to go. The picker can stay open while you are moved.
    var photoCall by rememberSaveable { mutableLongStateOf(0) }
    var photoRecipient by rememberSaveable(stateSaver = recipientSaver) {
        mutableStateOf<Recipient?>(null)
    }
    var photoChannel by rememberSaveable { mutableStateOf<Int?>(null) }
    var photoChannelName by rememberSaveable { mutableStateOf<String?>(null) }
    val photo =
        rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            if (uri != null)
                app.scope.launch {
                    val (call, channel, name) = Triple(photoCall, photoChannel, photoChannelName)
                    val recipient = photoRecipient
                    processing = true
                    error = null
                    try {
                        val html =
                            withContext(Dispatchers.IO) {
                                imageMessage(app, uri, photoLimit(state.maxImage))
                            }
                        val now = app.client.state.value
                        error =
                            when {
                                app.client.generation != call ->
                                    "You left that server before the photo was ready."
                                recipient != null && now.resolve(recipient) == null ->
                                    "Choose the recipient again."
                                now.connected &&
                                    recipient == null &&
                                    (now.channel?.id != channel ||
                                        now.channel?.goesBy(name) != true) ->
                                    "You left that channel before the photo was ready."
                                else -> app.client.sendText(html, recipient, channel, name, state.server)
                            }
                    } catch (failure: Exception) {
                        error = failure.message ?: "Could not attach the image"
                    }
                    processing = false
                    // The chat has been left, and its error line with it.
                    if (!scope.isActive)
                        error?.let { Toast.makeText(app, it, Toast.LENGTH_LONG).show() }
                }
        }
    val keyboard = LocalSoftwareKeyboardController.current
    val focusManager = LocalFocusManager.current
    // Keyed by the newest message, because a full history keeps its size as messages arrive.
    LaunchedEffect(messages.lastOrNull()?.id) {
        val newestIsOwn = messages.lastOrNull()?.own == true
        if (
            messages.isNotEmpty() &&
                (newestIsOwn ||
                    (list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: messages.lastIndex) >=
                        messages.lastIndex - 2)
        )
            list.animateScrollToItem(messages.lastIndex)
    }
    LaunchedEffect(list) {
        var followsLatestMessage = false
        snapshotFlow {
                Triple(
                    list.layoutInfo.viewportSize.height,
                    list.canScrollForward,
                    list.isScrollInProgress,
                )
            }
            .collect { (viewportHeight, canScrollForward, scrolling) ->
                val itemCount = list.layoutInfo.totalItemsCount
                if (viewportHeight == 0 || itemCount == 0) return@collect
                if (scrolling || !canScrollForward) followsLatestMessage = !canScrollForward
                // The keyboard took some height, or an image finished loading.
                else if (followsLatestMessage) list.requestScrollToItem(itemCount - 1)
            }
    }
    LaunchedEffect(list) {
        list.interactionSource.interactions.collect { interaction ->
            if (interaction is DragInteraction.Start) {
                keyboard?.hide()
                focusManager.clearFocus()
            }
        }
    }
    Column(Modifier.fillMaxSize()) {
        if (messages.isEmpty())
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
                EmptyState(
                    Icons.Rounded.Forum,
                    "No messages yet",
                    "Messages sent to your channel, or directly to you, show up here.",
                    Modifier.padding(top = 40.dp),
                )
            }
        else
            LazyColumn(
                Modifier.weight(1f).fillMaxWidth(),
                state = list,
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                itemsIndexed(messages, key = { _, message -> message.id }) { _, message ->
                    if (message.sender == null && !message.own) {
                        Box(
                            Modifier.fillMaxWidth().padding(vertical = 6.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            RichMessage(message.html, p.muted)
                        }
                    } else
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (message.own) Spacer(Modifier.width(40.dp))
                            else
                                Box(
                                    Modifier.clickable(onClickLabel = "View ${message.name}") {
                                        message.author?.let(state::resolve)?.let(onUser)
                                    }
                                ) {
                                    Avatar(message.name, size = 30)
                                }
                            Column(
                                Modifier.weight(1f),
                                horizontalAlignment =
                                    if (message.own) Alignment.End else Alignment.Start,
                                verticalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    if (!message.own)
                                        Text(
                                            message.name,
                                            style = MaterialTheme.typography.labelMedium,
                                            color = p.ink,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, false),
                                        )
                                    if (message.direct != null)
                                        StatusPill("DM", p.whisper, Icons.Rounded.Lock)
                                    if (
                                        message.channel != null && message.channelName != null &&
                                            (message.channel != state.self?.channel ||
                                                message.channelName != state.channel?.name)
                                    )
                                        StatusPill(
                                            "#${message.channelName}",
                                            p.muted,
                                        )
                                    Text(
                                        remember(message.time) {
                                            SimpleDateFormat("HH:mm", Locale.getDefault())
                                                .format(Date(message.time))
                                        },
                                        style = MaterialTheme.typography.labelSmall,
                                        color = p.muted,
                                    )
                                }
                                SelectionContainer {
                                    Column(
                                        Modifier.widthIn(max = 324.dp)
                                            .fillMaxWidth()
                                            .clip(MaterialTheme.shapes.medium)
                                            .background(if (message.own) p["ownBubble"] else p.surface)
                                            .border(
                                                1.dp,
                                                if (message.own) p["ownBubble"] else p["separator"],
                                                MaterialTheme.shapes.medium,
                                            )
                                            .padding(horizontal = 12.dp, vertical = 8.dp),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        RichMessage(
                                            message.html,
                                            if (message.own) p["onOwnBubble"] else p.ink,
                                        )
                                    }
                                }
                                if (message.refusal != null)
                                    Text(
                                        "Not delivered · ${message.refusal}",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = p.danger,
                                    )
                                else if (message.isLost)
                                    Text(
                                        "Not delivered · Try again",
                                        Modifier.clip(CircleShape)
                                            .clickable(
                                                enabled = state.connected,
                                                role = Role.Button,
                                            ) {
                                                error = app.client.retry(message)
                                            }
                                            .padding(horizontal = 8.dp, vertical = 6.dp),
                                        style = MaterialTheme.typography.labelMedium,
                                        color = p.danger,
                                    )
                            }
                            if (!message.own) Spacer(Modifier.width(40.dp))
                        }
                }
            }
        SectionDivider()
        error?.let {
            Text(
                it,
                color = p.danger,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(horizontal = 12.dp),
            )
        }
        if (processing) LinearProgressIndicator(Modifier.fillMaxWidth())
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(
                onClick = {
                    if (state.allowHtml) {
                        photoCall = app.client.generation
                        photoRecipient = direct
                        photoChannel = draftChannel ?: state.channel?.id
                        photoChannelName = draftName ?: state.channel?.name
                        photo.launch("image/*")
                    } else error = "This server does not allow images."
                },
                enabled = !processing && state.connected && !recipientLeft && !channelGone,
                modifier = Modifier.size(40.dp),
            ) {
                Icon(
                    Icons.Rounded.AddPhotoAlternate,
                    "Attach photo",
                    Modifier.size(22.dp),
                    tint = p.accent,
                )
            }
            Box {
                val scopeColor = if (direct != null) p.whisper else p.accent
                val destination =
                    if (recipientLeft) "Recipient left"
                    else if (channelGone) "Channel gone"
                    else if (direct != null) person?.name ?: direct.name
                    else state.channels[draftChannel]?.name ?: state.channel?.name ?: "Channel"
                Row(
                    Modifier.widthIn(max = if (compact) 84.dp else 112.dp)
                        .heightIn(min = 40.dp)
                        .clip(CircleShape)
                        .background(scopeColor.copy(alpha = .12f))
                        .clickable { destinations = true }
                        .padding(horizontal = 8.dp, vertical = 8.dp)
                        .semantics { contentDescription = "Send to $destination" },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        if (direct == null) Icons.Rounded.Tag else Icons.Rounded.Person,
                        null,
                        Modifier.size(12.dp),
                        tint = scopeColor,
                    )
                    Text(
                        destination,
                        Modifier.weight(1f, fill = false),
                        style = MaterialTheme.typography.labelSmall,
                        color = scopeColor,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Icon(Icons.Rounded.UnfoldMore, null, Modifier.size(10.dp), tint = scopeColor)
                }
                DropdownMenu(destinations, { destinations = false }) {
                    DropdownMenuItem(
                        text = { Text("#${state.channel?.name ?: "Channel"} (your channel)") },
                        onClick = {
                            pinChannel(draft.text.isNotEmpty())
                            onDirectClose()
                            destinations = false
                        },
                    )
                    state.users.values
                        .filter { it.session != state.me }
                        .sortedBy { it.name }
                        .forEach { user ->
                            DropdownMenuItem(
                                text = { Text(user.name) },
                                leadingIcon = { Icon(Icons.Rounded.Person, null) },
                                onClick = {
                                    onDirect(user.recipient)
                                    destinations = false
                                },
                            )
                        }
                }
            }
            BasicTextField(
                draft,
                Modifier.weight(1f)
                    .heightIn(min = 40.dp)
                    .background(
                        p["sunken"],
                        RoundedCornerShape(18.dp),
                    )
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = p.ink),
                cursorBrush = SolidColor(p.accent),
                lineLimits =
                    if (landscape) TextFieldLineLimits.SingleLine
                    else TextFieldLineLimits.MultiLine(maxHeightInLines = 5),
                inputTransformation = {
                    if (length == 0 || originalText.isEmpty()) pinChannel(length > 0 && direct == null)
                },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                onKeyboardAction = { send() },
                decorator = { field ->
                    if (draft.text.isEmpty())
                        Text(
                            "Message",
                            style = MaterialTheme.typography.bodyMedium,
                            color = p.muted,
                        )
                    field()
                },
            )
            IconButton(
                onClick = ::send,
                enabled = canSend,
                modifier = Modifier.size(40.dp),
            ) {
                Box(
                    Modifier.size(34.dp)
                        .background(if (canSend) p.accent else p.muted, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Rounded.ArrowUpward,
                        "Send message",
                        Modifier.size(18.dp),
                        tint = p["onAccent"],
                    )
                }
            }
        }
    }
}

private fun imageMessage(context: android.content.Context, uri: Uri, maxSize: Int): String {
    val bytes =
        context.contentResolver.openInputStream(uri)?.use {
            it.readBounded(20 * 1024 * 1024, "Choose an image smaller than 20 MB.")
        } ?: error("Could not read image")
    var bitmap =
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) {
            decoder,
            info,
            _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            val scale = (1280f / maxOf(info.size.width, info.size.height)).coerceAtMost(1f)
            decoder.setTargetSize(
                (info.size.width * scale).toInt().coerceAtLeast(1),
                (info.size.height * scale).toInt().coerceAtLeast(1),
            )
            // JPEG has no transparency, and turns what was clear black.
            decoder.setPostProcessor { canvas ->
                canvas.drawColor(android.graphics.Color.WHITE, PorterDuff.Mode.DST_OVER)
                PixelFormat.OPAQUE
            }
        }
    try {
        repeat(8) { iteration ->
            val output = ByteArrayOutputStream()
            bitmap.compress(
                Bitmap.CompressFormat.JPEG,
                (85 - iteration * 5).coerceAtLeast(50),
                output,
            )
            val html = photoHtml(output.toByteArray())
            if (html.length <= maxSize) return html
            if (bitmap.width < 80 || bitmap.height < 80)
                error("The server's image limit is too small for this photo.")
            val smaller =
                bitmap.scale(
                    (bitmap.width * .75f).toInt().coerceAtLeast(1),
                    (bitmap.height * .75f).toInt().coerceAtLeast(1),
                    true,
                )
            if (smaller !== bitmap) bitmap.recycle()
            bitmap = smaller
        }
        error("The photo could not fit this server's image limit.")
    } finally {
        bitmap.recycle()
    }
}
