package com.alaarab.mutter.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

/** Tells the keyboard not to learn, suggest or correct what is typed. */
internal val SecretKeyboard =
    KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password)

/** A secure field draws dots, but gives accessibility services the letters without this. */
internal fun Modifier.reportsDotsFor(state: TextFieldState) = semantics {
    editableText = AnnotatedString("•".repeat(state.text.length))
}

@Composable
fun FormField(
    state: TextFieldState,
    title: String,
    secret: Boolean = false,
    keyboardType: KeyboardType = KeyboardType.Text,
) {
    val p = LocalPalette.current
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
            modifier.reportsDotsFor(state),
            textStyle = style,
            cursorBrush = cursor,
            textObfuscationMode = TextObfuscationMode.Hidden,
            keyboardOptions = SecretKeyboard.copy(imeAction = ImeAction.Done),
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
