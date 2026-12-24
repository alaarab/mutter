package com.alaarab.mutter.ui

// Possessive, so that a long tag that never closes takes no longer than its length.
private val tag = Regex("<(/?)([a-zA-Z][a-zA-Z0-9]*+)([^<>]*+)>")
private val listStart = Regex("\\bstart=[\"']?(\\d{1,9})")
private val webAddress = Regex("https?://[^\\s<>\"']+")
private const val PUNCTUATION_AFTER_A_LINK = ".,;:!?]"

/**
 * Android's HTML parser runs the lines of a code block together and drops `code` and the markers of
 * lists. This writes them with tags and text it keeps. The spaces of a code block come out of the
 * parser as no-break spaces.
 */
fun withCodeAndListsKept(html: String): String = buildString {
    // The next number of each open list, or null where it has bullets.
    val lists = ArrayDeque<Int?>()
    var isInBlock = false
    var textStart = 0
    fun appendText(end: Int) {
        val text = html.substring(textStart, end)
        append(
            if (isInBlock) text.replace("\r\n", "\n").replace("\n", "<br>").replace(" ", "&nbsp;")
            else text
        )
    }
    for (match in tag.findAll(html)) {
        appendText(match.range.first)
        textStart = match.range.last + 1
        val (slash, name, attributes) = match.destructured
        val closes = slash.isNotEmpty()
        when (val element = name.lowercase()) {
            "pre" -> {
                if (closes == isInBlock) append(if (closes) "</tt></p>" else "<p><tt>")
                isInBlock = !closes
            }
            "code" -> if (!isInBlock) append(if (closes) "</tt>" else "<tt>")
            "ol",
            "ul" -> {
                append(match.value)
                if (closes) lists.removeLastOrNull()
                else if (element == "ul") lists.addLast(null)
                else lists.addLast(listStart.find(attributes)?.groupValues?.get(1)?.toInt() ?: 1)
            }
            "li" -> {
                append(match.value)
                val number = lists.lastOrNull()
                if (number != null && !closes) lists[lists.lastIndex] = number + 1
                if (!closes) append(if (number == null) "• " else "$number. ")
            }
            else -> append(match.value)
        }
    }
    appendText(html.length)
}

/** Where the web addresses in plain text are, as most people send them without a link around. */
fun webAddresses(text: String): List<IntRange> =
    webAddress
        .findAll(text)
        .map { it.range.first until it.range.first + withoutTrailingPunctuation(it.value).length }
        .toList()

// The punctuation after a link belongs to the sentence, except for a bracket it opened itself.
private fun withoutTrailingPunctuation(address: String): String {
    var unopened = address.count { it == ')' } - address.count { it == '(' }
    return address.dropLastWhile { last ->
        if (last == ')' && unopened > 0) {
            unopened--
            true
        } else last in PUNCTUATION_AFTER_A_LINK
    }
}
