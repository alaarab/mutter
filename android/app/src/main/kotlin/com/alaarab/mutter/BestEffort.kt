package com.alaarab.mutter

/**
 * Runs [block] and drops any failure. For cleanup and fire-and-forget calls
 * whose failure changes nothing, where `runCatching` would leave a `Result`
 * nobody reads (Kotlin 2.5 reports that as an unused return value).
 */
internal inline fun bestEffort(block: () -> Unit) {
    try {
        block()
    } catch (ignored: Throwable) {
    }
}
