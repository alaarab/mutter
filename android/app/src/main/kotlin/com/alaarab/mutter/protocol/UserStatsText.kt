package com.alaarab.mutter.protocol

/** What a UserStats message says about someone. The server leaves out what we may not see. */
fun userStatsText(name: String, stats: Fields): String =
    listOfNotNull(
            name,
            stats.messages(12).firstOrNull()?.text(2)?.ifBlank { null },
            if (stats.has(16)) "Connected for ${durationText(stats.long(16))}" else null,
            if (stats.has(17)) "Idle for ${durationText(stats.long(17))}" else null,
            if (stats.has(18)) "Verified certificate: ${yesOrNo(stats.bool(18))}" else null,
            if (stats.has(19)) "Opus: ${yesOrNo(stats.bool(19))}" else null,
        )
        .joinToString("\n")

private fun yesOrNo(value: Boolean) = if (value) "yes" else "no"

private fun durationText(seconds: Long): String {
    val minutes = seconds / 60
    val hours = minutes / 60
    return when {
        minutes == 0L -> "$seconds s"
        hours == 0L -> "$minutes min"
        hours < 24 -> "$hours h ${minutes % 60} min"
        else -> "${hours / 24} d ${hours % 24} h"
    }
}
