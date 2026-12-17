package com.soundsync.app.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

object SoundSyncColors {
    val Bg = Color(0xFF070911)
    val Panel = Color(0xFF0F1422)
    val Surface = Color(0xFF161D31)
    val Border = Color(0xFF232C44)
    val Cyan = Color(0xFF38BDF8)
    val Violet = Color(0xFF8B5CF6)
    val Green = Color(0xFF22C55E)
    val Red = Color(0xFFEF4444)
    val Text = Color(0xFFF8FAFC)
    val Muted = Color(0xFF94A3B8)
}

private val DarkScheme = darkColorScheme(
    primary = SoundSyncColors.Cyan,
    secondary = SoundSyncColors.Violet,
    background = SoundSyncColors.Bg,
    surface = SoundSyncColors.Panel,
    onPrimary = Color.White,
    onBackground = SoundSyncColors.Text,
    onSurface = SoundSyncColors.Text
)

@Composable
fun SoundSyncTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = DarkScheme,
        content = content
    )
}
