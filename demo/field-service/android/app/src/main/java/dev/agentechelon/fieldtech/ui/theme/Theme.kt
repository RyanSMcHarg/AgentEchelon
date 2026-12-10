package dev.agentechelon.fieldtech.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val Brand = Color(0xFF1F5F8B)
private val BrandLight = Color(0xFF8CC3EA)

private val Light = lightColorScheme(primary = Brand, background = Color(0xFFF7F9FB))
private val Dark = darkColorScheme(primary = BrandLight)

@Composable
fun FieldTechTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = if (isSystemInDarkTheme()) Dark else Light, content = content)
}
