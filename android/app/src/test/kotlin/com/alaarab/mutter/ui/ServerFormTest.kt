package com.alaarab.mutter.ui

import com.alaarab.mutter.data.Server
import org.junit.Assert.*
import org.junit.Test

class ServerFormTest {
    private val saved =
        Server(host = "voice.example.com", port = 64738, username = "sam", fingerprint = "pin")

    @Test
    fun spacesAroundAPastedLoginAreIgnored() {
        val edited = saved.withLogin(" voice.example.com ", "64739 ", " alex ")
        assertEquals("voice.example.com", edited?.host)
        assertEquals(64739, edited?.port)
        assertEquals("alex", edited?.username)
    }

    @Test
    fun loginsThatCannotConnectAreRejected() {
        assertNull(saved.withLogin("", "64738", "sam"))
        assertNull(saved.withLogin("voice example", "64738", "sam"))
        assertNull(saved.withLogin("https://voice.example.com", "64738", "sam"))
        assertNull(saved.withLogin("voice.example.com", "64738", " "))
        for (port in listOf("", "0", "65536", "-1", "abc"))
            assertNull(port, saved.withLogin("voice.example.com", port, "sam"))
    }

    @Test
    fun aNewAddressDropsTheOldServersCertificate() {
        assertEquals("", saved.withLogin("other.example.com", "64738", "sam")?.fingerprint)
        assertEquals("", saved.withLogin("voice.example.com", "64739", "sam")?.fingerprint)
    }

    @Test
    fun theSameAddressKeepsItsCertificate() {
        assertEquals(saved.copy(username = "alex"), saved.withLogin(saved.host, "64738", "alex"))
        assertEquals("pin", saved.withLogin("Voice.Example.com", "64738", "sam")?.fingerprint)
    }

    @Test
    fun onlyAChangedLoginIsAnotherCall() {
        val inCall = saved.copy(fingerprint = "", lastUsed = 5)
        assertTrue(saved.copy(name = "Home", favorite = true, lastUsed = 9).joinsLike(inCall))
        assertFalse(saved.copy(username = "alex").joinsLike(inCall))
        assertFalse(saved.copy(id = "another").joinsLike(inCall))
        assertFalse(saved.joinsLike(null))
    }
}
