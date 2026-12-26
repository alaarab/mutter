package com.alaarab.mutter

import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.platform.app.InstrumentationRegistry

fun describeActiveWindow(): String {
    fun describe(node: AccessibilityNodeInfo?): String {
        if (node == null) return "No active window"
        return "${node.viewIdResourceName}: ${node.text}\n" +
            (0 until node.childCount).joinToString("\n") { describe(node.getChild(it)) }
    }
    return describe(InstrumentationRegistry.getInstrumentation().uiAutomation.rootInActiveWindow)
}

fun grantLocalNetworkPermission() {
    if (android.os.Build.VERSION.SDK_INT >= 37) {
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
            "com.alaarab.mutter", android.Manifest.permission.ACCESS_LOCAL_NETWORK,
        )
    }
}

fun grantCallPermissions() {
    grantLocalNetworkPermission()
    val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
    automation.grantRuntimePermission("com.alaarab.mutter", "android.permission.RECORD_AUDIO")
    if (android.os.Build.VERSION.SDK_INT >= 33)
        automation.grantRuntimePermission(
            "com.alaarab.mutter",
            "android.permission.POST_NOTIFICATIONS",
        )
    if (android.os.Build.VERSION.SDK_INT >= 31)
        automation.grantRuntimePermission(
            "com.alaarab.mutter",
            "android.permission.BLUETOOTH_CONNECT",
        )
}

fun MutterApplication.forgetTestServers(host: String) {
    store.servers.value
        .filter { it.host == host && it.port in 64740..64746 }
        .forEach { store.deleteServer(it.id) }
}

/**
 * Hides the keyboard and waits until it stays away. Not with the Back key: just after the phone
 * was turned the keyboard is already visible but does not take Back yet, so Back leaves the page.
 */
fun AndroidComposeTestRule<*, MainActivity>.dismissKeyboard() {
    val keyboard = WindowInsetsCompat.Type.ime()
    var goneSince: Long? = null
    waitUntil(10000) {
        val visible = runOnUiThread {
            val view = activity.window.decorView
            val visible = ViewCompat.getRootWindowInsets(view)?.isVisible(keyboard) == true
            if (visible) WindowCompat.getInsetsController(activity.window, view).hide(keyboard)
            visible
        }
        val now = SystemClock.uptimeMillis()
        goneSince =
            if (visible || onAllNodesWithTag("sessionNavigation").fetchSemanticsNodes().isEmpty()) null
            else goneSince ?: now
        goneSince?.let { now - it >= 500 } == true
    }
    waitForIdle()
}
