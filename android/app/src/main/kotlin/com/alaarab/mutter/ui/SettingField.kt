package com.alaarab.mutter.ui

// Ignore echoes to preserve selection, and let pending edits reach the store first.
internal fun shouldApplySetting(text: String, lastFromStore: String, incoming: String): Boolean =
    text == lastFromStore && incoming != lastFromStore
