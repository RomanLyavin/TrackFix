package com.trackfix.app

import androidx.appcompat.app.AppCompatDelegate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemePreferenceTest {

    @Test
    fun storedValuesRoundTrip() {
        for (choice in ThemeChoice.values()) {
            assertEquals(choice, ThemePreference.fromStoredValue(ThemePreference.toStoredValue(choice)))
        }
    }

    @Test
    fun missingOrUnknownValueMeansFollowSystem() {
        assertEquals(ThemeChoice.FOLLOW_SYSTEM, ThemePreference.fromStoredValue(null))
        assertEquals(ThemeChoice.FOLLOW_SYSTEM, ThemePreference.fromStoredValue("broken"))
        assertEquals(ThemeChoice.FOLLOW_SYSTEM, ThemePreference.fromStoredValue(""))
    }

    @Test
    fun explicitChoiceOverridesSystem() {
        assertTrue(ThemePreference.isDark(ThemeChoice.DARK, systemDark = false))
        assertFalse(ThemePreference.isDark(ThemeChoice.LIGHT, systemDark = true))
        assertTrue(ThemePreference.isDark(ThemeChoice.FOLLOW_SYSTEM, systemDark = true))
        assertFalse(ThemePreference.isDark(ThemeChoice.FOLLOW_SYSTEM, systemDark = false))
    }

    @Test
    fun delegateModesMatchAppCompatConstants() {
        assertEquals(
            AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM,
            ThemePreference.delegateMode(ThemeChoice.FOLLOW_SYSTEM)
        )
        assertEquals(
            AppCompatDelegate.MODE_NIGHT_YES,
            ThemePreference.delegateMode(ThemeChoice.DARK)
        )
        assertEquals(
            AppCompatDelegate.MODE_NIGHT_NO,
            ThemePreference.delegateMode(ThemeChoice.LIGHT)
        )
    }
}
