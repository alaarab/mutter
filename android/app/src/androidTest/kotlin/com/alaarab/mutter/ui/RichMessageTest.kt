package com.alaarab.mutter.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.*
import org.junit.Test

class RichMessageTest {
    @Test
    fun formattingAndPlainLinksFromOtherClientsShow() {
        val message =
            annotatedMessage(
                "<i>so</i> <s>no</s><pre><code>if (a)\n  go()</code></pre>" +
                    "<a href=\"HTTPS://a.b\">https://a.b</a> and https://c.d.",
                Color.Red,
            )
        assertEquals("so no\nif (a)\n  go()\nhttps://a.b and https://c.d.", message.text)
        fun styled(text: String) =
            message.spanStyles.first { message.text.substring(it.start, it.end) == text }.item
        assertEquals(FontStyle.Italic, styled("so").fontStyle)
        assertEquals(TextDecoration.LineThrough, styled("no").textDecoration)
        assertEquals(FontFamily.Monospace, styled("if (a)\n  go()").fontFamily)
        val links = message.getLinkAnnotations(0, message.length)
        assertEquals(
            listOf("https://a.b", "https://c.d"),
            links.map { (it.item as LinkAnnotation.Url).url },
        )
        assertEquals("https://c.d", message.text.substring(links.last().start, links.last().end))
    }
}
