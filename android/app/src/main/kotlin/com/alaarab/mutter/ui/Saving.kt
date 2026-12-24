package com.alaarab.mutter.ui

import android.widget.Toast
import com.alaarab.mutter.MutterApplication
import java.io.IOException

/** Runs a change that writes to storage. A full disk gets a message instead of ending the call. */
internal fun MutterApplication.saving(change: () -> Unit) {
    try {
        change()
    } catch (_: IOException) {
        Toast.makeText(this, "Couldn’t save. This device may be out of storage.", Toast.LENGTH_LONG)
            .show()
    }
}
