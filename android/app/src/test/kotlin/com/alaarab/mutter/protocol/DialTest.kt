package com.alaarab.mutter.protocol

import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import org.junit.Assert.*
import org.junit.Test

class DialTest {
    private val silent = InetAddress.getByAddress("server", byteArrayOf(127, 0, 0, 2))
    private val listening = InetAddress.getByAddress("server", byteArrayOf(127, 0, 0, 1))

    @Test
    fun anAddressNobodyListensOnDoesNotHideTheOneThatWorks() {
        ServerSocket(0, 1, listening).use { server ->
            val opened = mutableListOf<Socket>()
            dial(arrayOf(silent, listening), server.localPort, 1000, opened::add).use { socket ->
                assertEquals(listening, socket.inetAddress)
                assertEquals(2, opened.size)
                assertTrue("the failed attempt is closed", opened[0].isClosed)
                assertSame(socket, opened[1])
            }
        }
    }

    @Test
    fun aCancelledDialTriesNoFurtherAddress() {
        ServerSocket(0, 1, listening).use { server ->
            var attempts = 0
            assertThrows(IllegalStateException::class.java) {
                dial(arrayOf(silent, listening), server.localPort, 1000) {
                    if (++attempts == 2) error("cancelled")
                }
            }
            assertEquals(2, attempts)
        }
    }

    @Test
    fun aServerThatIsDownReportsTheFailure() {
        val port = ServerSocket(0, 1, listening).use { it.localPort }
        assertThrows(IOException::class.java) { dial(arrayOf(listening), port, 1000) {} }
    }
}
