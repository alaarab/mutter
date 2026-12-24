package com.alaarab.mutter.data

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class BoundedInputTest {
    @Test
    fun readsUpToTheLimit() {
        val bytes = ByteArray(10_000) { it.toByte() }
        assertArrayEquals(bytes, bytes.inputStream().readBounded(bytes.size))
    }

    @Test
    fun explainsWhatWasTooLarge() {
        val failure =
            assertThrows(IllegalArgumentException::class.java) {
                ByteArray(10_001).inputStream().readBounded(10_000, "Choose a smaller image.")
            }
        assertEquals("Choose a smaller image.", failure.message)
    }
}
