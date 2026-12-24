package com.alaarab.mutter.data

import java.security.InvalidKeyException
import java.security.ProviderException
import javax.crypto.AEADBadTagException
import org.junit.Assert.*
import org.junit.Test

class RetryingKeystoreTest {
    private var attempts = 0

    private fun failing(times: Int, error: Exception) = runCatching {
        retryingKeystore(pauseMillis = 0) { if (++attempts <= times) throw error else "read" }
    }

    @Test
    fun aMomentaryFailureIsTriedAgain() {
        assertEquals("read", failing(2, ProviderException("busy")).getOrThrow())
        assertEquals(3, attempts)
    }

    @Test
    fun aLastingFailureIsReportedAfterAFewTries() {
        val error = InvalidKeyException("gone")
        assertSame(error, failing(Int.MAX_VALUE, error).exceptionOrNull())
        assertEquals(4, attempts)
    }

    @Test
    fun changedDataIsNotTriedAgain() {
        val error = AEADBadTagException()
        assertSame(error, failing(Int.MAX_VALUE, error).exceptionOrNull())
        assertEquals(1, attempts)
    }
}
