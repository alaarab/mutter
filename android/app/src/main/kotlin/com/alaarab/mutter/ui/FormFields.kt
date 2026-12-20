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

internal class FormFieldState(val state: TextFieldState, val input: InputTransformation)

// The owner handles restoration, so passwords need no extra saved-state copy.
@Composable
internal fun rememberFormFieldState(value: String, change: (String) -> Unit): FormFieldState {
    val onChange by rememberUpdatedState(change)
    val sync = remember { FormFieldSync(value) }
    val field = remember {
        FormFieldState(
            TextFieldState(value),
            InputTransformation {
                // Save and Connect can read the owner immediately after this edit.
                val text = asCharSequence().toString()
                if (!text.contentEquals(originalText)) sync.edit(text, onChange)
            },
        )
    }
    SideEffect {
        sync.replacement(value)?.let { field.state.setTextAndPlaceCursorAtEnd(it) }
    }
    return field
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
    val fieldState = rememberFormFieldState(value, change)
    val modifier =
        Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(vertical = 10.dp).semantics {
            contentDescription = title
        }
    val style = MaterialTheme.typography.bodyLarge.copy(color = p.ink)
    val cursor = SolidColor(p.accent)
    val decorator = TextFieldDecorator { field ->
        if (fieldState.state.text.isEmpty())
            Text(title, style = MaterialTheme.typography.bodyLarge, color = p.muted)
        field()
    }
    if (secret) {
        BasicSecureTextField(
            fieldState.state,
            modifier,
            inputTransformation = fieldState.input,
            textStyle = style,
            cursorBrush = cursor,
            textObfuscationMode = TextObfuscationMode.Hidden,
            keyboardOptions =
                KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
            decorator = decorator,
        )
    } else {
        BasicTextField(
            fieldState.state,
            modifier,
            inputTransformation = fieldState.input,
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
