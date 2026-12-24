package com.alaarab.mutter.ui

import java.net.URLEncoder
import java.util.Base64
import org.junit.Assert.*
import org.junit.Test

class MessageImagesTest {
    // Encodes to base64 with "+", "/" and "=" in it.
    private val bytes = ByteArray(200) { (it * 37 + 251).toByte() }
    private val base64 = Base64.getEncoder().encodeToString(bytes)

    @Test
    fun plainBase64ImagesDecode() {
        assertArrayEquals(bytes, dataImageBytes("data:image/png;base64,$base64"))
    }

    @Test
    fun desktopMumblePercentEncodedImagesDecode() {
        assertTrue(listOf('+', '/', '=').all { it in base64 })
        val encoded = base64.chunked(72).joinToString("\n") { URLEncoder.encode(it, "UTF-8") }
        assertArrayEquals(bytes, dataImageBytes("data:image/PNG;base64,$encoded"))
    }

    @Test
    fun aPlusSurvivesInAPartlyEncodedImage() {
        val encoded = base64.replace("/", "%2F")
        assertArrayEquals(bytes, dataImageBytes("data:image/png;base64,$encoded"))
    }

    @Test
    fun imageSourcesAreFoundInOrderUpToTheLimit() {
        assertEquals(
            listOf("data:image/png;base64,AA==", "https://example.com/a?b=1&c=2"),
            imageSources(
                "Look <IMG alt=\"x\" src='data:image/png;base64,AA=='/><img alt=\"none\">" +
                    "<img src=\"https://example.com/a?b=1&amp;c=2\" alt=\"y\">"
            ),
        )
        assertEquals(8, imageSources("<img src=\"a\">".repeat(20)).size)
    }

    @Test
    fun imagesAreRemovedFromTheText() {
        assertEquals("a b", withoutImages("a <img src=\"x\">b"))
    }

    @Test(timeout = 10_000)
    fun aHugeUnclosedImageTagIsRejectedQuickly() {
        assertEquals(emptyList<String>(), imageSources("<img " + "src='a' ".repeat(200_000)))
    }
}
