package com.alaarab.mutter.ui

internal class FormFieldSync(private var ownerValue: String) {
    private val pending = ArrayDeque<String>()

    fun edit(text: String, change: (String) -> Unit) {
        pending.addLast(text)
        change(text)
    }

    // Recomposition can skip intermediate values. An echo acknowledges all edits
    // through that value, but must leave newer edits and the selection untouched.
    fun replacement(value: String): String? {
        if (value == ownerValue) return null
        ownerValue = value
        val index = pending.indexOf(value)
        if (index >= 0) {
            repeat(index + 1) { pending.removeFirst() }
            return null
        }
        pending.clear()
        return value
    }
}
