package com.alaarab.mutter.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

// Keep the owner's value authoritative without resetting selection on echoed edits.
// The owner handles restoration, so passwords need no extra saved-state copy.
@Composable
internal fun rememberFormFieldState(value: String, change: (String) -> Unit): TextFieldState {
    val state = remember { TextFieldState(value) }
    val onChange by rememberUpdatedState(change)
    val ownerValue by rememberUpdatedState(value)
    LaunchedEffect(state) {
        var synced = value
        snapshotFlow { ownerValue to state.text.toString() }
            .collect { (external, text) ->
                // Prefer a pending keystroke if an earlier edit comes back in the same frame.
                if (text != synced) {
                    synced = text
                    onChange(text)
                } else if (external != synced) {
                    synced = external
                    state.setTextAndPlaceCursorAtEnd(external)
                }
            }
    }
    return state
}

@Composable
fun FormField(
    value: String,
    change: (String) -> Unit,
    title: String,
    secret: Boolean = false,
    keyboardType: KeyboardType = KeyboardType.Text,
) {
    val p = LocalPalette.current
    val state = rememberFormFieldState(value, change)
    val modifier =
        Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(vertical = 10.dp).semantics {
            contentDescription = title
        }
    val style = MaterialTheme.typography.bodyLarge.copy(color = p.ink)
    val cursor = SolidColor(p.accent)
    val decorator = TextFieldDecorator { field ->
        if (state.text.isEmpty())
            Text(title, style = MaterialTheme.typography.bodyLarge, color = p.muted)
        field()
    }
    if (secret) {
        BasicSecureTextField(
            state,
            modifier,
            textStyle = style,
            cursorBrush = cursor,
            textObfuscationMode = TextObfuscationMode.Hidden,
            keyboardOptions =
                KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
            decorator = decorator,
        )
    } else {
        BasicTextField(
            state,
            modifier,
            textStyle = style,
            cursorBrush = cursor,
            lineLimits = TextFieldLineLimits.SingleLine,
            keyboardOptions = KeyboardOptions(keyboardType = keyboardType, imeAction = ImeAction.Done),
            decorator = decorator,
        )
    }
}

@Composable
fun DetailRow(title: String, value: String) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
        Text(
            value,
            Modifier.weight(1f),
            style = MaterialTheme.typography.bodyMedium,
            color = LocalPalette.current.muted,
            textAlign = TextAlign.End,
        )
    }
}
