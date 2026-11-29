package com.trackfix.app

import androidx.appcompat.app.AppCompatDelegate
import android.content.SharedPreferences

/**
 * Theme choice persisted between launches.
 *
 * FOLLOW_SYSTEM is the default: the checkbox simply mirrors the current system
 * setting until the user makes an explicit choice, which then overrides it.
 */
enum class ThemeChoice { FOLLOW_SYSTEM, DARK, LIGHT }

object ThemePreference {
    const val PREFS_NAME = "theme_preferences"
    const val KEY_CHOICE = "theme_choice"

    private const val VALUE_SYSTEM = "system"
    private const val VALUE_DARK = "dark"
    private const val VALUE_LIGHT = "light"

    fun toStoredValue(choice: ThemeChoice): String = when (choice) {
        ThemeChoice.FOLLOW_SYSTEM -> VALUE_SYSTEM
        ThemeChoice.DARK -> VALUE_DARK
        ThemeChoice.LIGHT -> VALUE_LIGHT
    }

    fun fromStoredValue(value: String?): ThemeChoice = when (value) {
        VALUE_DARK -> ThemeChoice.DARK
        VALUE_LIGHT -> ThemeChoice.LIGHT
        else -> ThemeChoice.FOLLOW_SYSTEM
    }

    fun isDark(choice: ThemeChoice, systemDark: Boolean): Boolean = when (choice) {
        ThemeChoice.FOLLOW_SYSTEM -> systemDark
        ThemeChoice.DARK -> true
        ThemeChoice.LIGHT -> false
    }

    fun delegateMode(choice: ThemeChoice): Int = when (choice) {
        ThemeChoice.FOLLOW_SYSTEM -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
        ThemeChoice.DARK -> AppCompatDelegate.MODE_NIGHT_YES
        ThemeChoice.LIGHT -> AppCompatDelegate.MODE_NIGHT_NO
    }

    fun read(preferences: SharedPreferences): ThemeChoice =
        fromStoredValue(preferences.getString(KEY_CHOICE, null))

    fun write(preferences: SharedPreferences, choice: ThemeChoice) {
        preferences.edit().putString(KEY_CHOICE, toStoredValue(choice)).apply()
    }
}
