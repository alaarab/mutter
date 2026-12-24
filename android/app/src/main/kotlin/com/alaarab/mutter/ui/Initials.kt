package com.alaarab.mutter.ui

import java.text.BreakIterator

private val whitespace = Regex("\\s+")

/** The first letter of the first two words. An emoji or accented letter counts as one letter. */
fun initials(name: String): String =
    name
        .split(whitespace)
        .filter { it.isNotEmpty() }
        .take(2)
        .joinToString("") { word ->
            val letters = BreakIterator.getCharacterInstance().apply { setText(word) }
            word.substring(0, letters.next()).uppercase()
        }
        .ifEmpty { "?" }
