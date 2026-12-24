package com.alaarab.mutter.sharing

import org.junit.Assert.*
import org.junit.Test

class SignalQueueTest {
    private var now = 1000L
    private val queue = SignalQueue { now }

    private fun add(name: String, count: Int = 1, replaces: String? = null, once: Boolean = false) =
        queue.add(listOf(1), List(count) { "$name$it".toByteArray() }, replaces, once)

    private fun drainAll(): List<String> = buildList {
        while (true) {
            now += queue.delayMillis() ?: break
            add(queue.take()!!.data.decodeToString())
        }
    }

    @Test
    fun aBurstLeavesAtOnceAndTheRestAtThreeASecond() {
        add("a", count = 15)
        repeat(12) {
            assertEquals(0L, queue.delayMillis())
            assertNotNull(queue.take())
        }
        assertNull(queue.take())
        val started = now
        assertEquals(listOf("a12", "a13", "a14"), drainAll())
        assertTrue("took ${now - started} ms", now - started in 1000..1010)
        assertNull(queue.delayMillis())
    }

    @Test
    fun aFullQueueKeepsAnnounceAndStop() {
        add("announce", once = true)
        repeat(30) { add("offer$it-", count = 3) }
        add("stop", once = true)
        val sent = drainAll()
        assertTrue(sent.size <= SignalQueue.CAPACITY)
        assertEquals("announce0", sent.first())
        assertEquals("stop0", sent.last())
        assertFalse("the oldest offer went", "offer0-0" in sent)
        assertTrue("whole messages are kept", sent.containsAll(listOf("offer29-0", "offer29-2")))
    }

    @Test
    fun aNewerOfferReplacesTheOneStillWaiting() {
        add("old", count = 2, replaces = "offer:1:x")
        add("other", replaces = "offer:2:x")
        add("new", count = 2, replaces = "offer:1:x")
        queue.drop("offer:2:x")
        assertEquals(listOf("new0", "new1"), drainAll())
    }
}
