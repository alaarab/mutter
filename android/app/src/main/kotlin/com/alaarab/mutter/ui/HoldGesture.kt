package com.alaarab.mutter.ui

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.ui.input.pointer.PointerInputScope

/**
 * Reports a press until the finger lifts, wherever it slides meanwhile. A tap detector gives up
 * once the finger drifts off the button, which cut people off mid-sentence.
 */
suspend fun PointerInputScope.detectHold(onHold: (Boolean) -> Unit) = awaitEachGesture {
    awaitFirstDown().consume()
    onHold(true)
    try {
        do {
            val changes = awaitPointerEvent().changes
            changes.forEach { it.consume() }
        } while (changes.any { it.pressed })
    } finally {
        onHold(false)
    }
}
