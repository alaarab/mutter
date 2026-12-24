package com.alaarab.mutter.ui

import org.junit.Assert.*
import org.junit.Test

class MessageFormatTest {
    private fun addressesIn(text: String) = webAddresses(text).map(text::substring)

    @Test
    fun aCodeBlockKeepsItsLinesAndSpaces() {
        assertEquals(
            "look:<p><tt>if&nbsp;(a&nbsp;&lt;&nbsp;b)&nbsp;{<br>&nbsp;&nbsp;go();<br>}</tt></p>done now",
            withCodeAndListsKept(
                "look:<pre><code class=\"language-js\">if (a &lt; b) {\n  go();\n}</code></pre>done now"
            ),
        )
        assertEquals("run <tt>a b</tt> now", withCodeAndListsKept("run <code>a b</code> now"))
    }

    @Test
    fun listsKeepTheirMarkers() {
        assertEquals(
            "<ol start=\"3\"><li>3. a<ul><li>• b</li></ul></li><li>4. c</li></ol>",
            withCodeAndListsKept("<ol start=\"3\"><li>a<ul><li>b</li></ul></li><li>c</li></ol>"),
        )
        assertEquals("<OL><LI>1. a</LI></OL>", withCodeAndListsKept("<OL><LI>a</LI></OL>"))
    }

    @Test
    fun otherAndBrokenMarkupIsLeftAlone() {
        for (html in
            listOf("a < b", "<b>x</b> <i>y</i>", "</li></ol>", "a  b\nc", "")) assertEquals(
            html,
            withCodeAndListsKept(html),
        )
        assertEquals("<p><tt>a<br>b", withCodeAndListsKept("<pre>a\nb"))
    }

    @Test
    fun webAddressesAreFoundWithoutThePunctuationAfterThem() {
        assertEquals(
            listOf("https://a.b/c", "http://x.y", "https://en.wikipedia.org/wiki/Mercury_(planet)"),
            addressesIn(
                "See https://a.b/c, (http://x.y). https://en.wikipedia.org/wiki/Mercury_(planet)!"
            ),
        )
        assertEquals(emptyList<String>(), addressesIn("ftp://a.b https:/c mailto:d@e.f"))
        assertEquals(listOf("https://a.b"), addressesIn("https://a.b" + ")".repeat(100_000)))
    }

    @Test(timeout = 5_000)
    fun aLongMessageMeantToBeSlowIsNot() {
        for (piece in
            listOf(
                "<",
                "<a",
                "a",
                "<li>",
                "<ol>",
                "<pre>",
                "</pre>",
                "&nbsp;",
                "https://",
            )) for (html in
            listOf(piece.repeat(130_000 / piece.length), "<" + piece.repeat(20_000))) {
            withCodeAndListsKept(html)
            webAddresses(html)
        }
    }
}
