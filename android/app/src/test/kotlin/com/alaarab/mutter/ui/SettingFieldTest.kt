package com.alaarab.mutter.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingFieldTest {
    @Test
    fun untouchedFieldFollowsExternalChangesIncludingClears() {
        assertTrue(shouldApplySetting("old", "old", "new"))
        assertTrue(shouldApplySetting("new", "new", ""))
    }

    @Test
    fun pendingEditSurvivesReload() {
        assertFalse(shouldApplySetting("typing", "old", "new"))
    }

    @Test
    fun echoDoesNotResetCursor() {
        assertFalse(shouldApplySetting("typed", "typed", "typed"))
    }
}
