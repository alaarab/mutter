package com.alaarab.mutter.ui

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Typeface
import android.text.Html
import android.text.style.CharacterStyle
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.text.style.URLSpan
import android.util.LruCache
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import com.alaarab.mutter.bestEffort
import java.security.MessageDigest
import java.util.Base64
import java.util.BitSet
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val INLINE_PARSE_CHARACTERS = 4000
private const val LONGEST_IMAGE_SIDE = 1280
private const val DECODED_IMAGE_BYTES = 24 * 1024 * 1024

/** Without this, scrolling back to a picture decodes it again and moves the chat as it appears. */
internal val decodedImages =
    object : LruCache<String, Bitmap>(DECODED_IMAGE_BYTES) {
        override fun sizeOf(key: String, value: Bitmap) = key.length + value.allocationByteCount
    }

internal fun annotatedMessage(html: String, color: Color): AnnotatedString {
    val source =
        Html.fromHtml(withCodeAndListsKept(withoutImages(html)), Html.FROM_HTML_MODE_COMPACT)
    val text = source.toString().replace('\u00A0', ' ').trimEnd()
    val linkStyle =
        TextLinkStyles(SpanStyle(color = color, textDecoration = TextDecoration.Underline))
    return buildAnnotatedString {
        append(text)
        val linked = BitSet(text.length)
        source.getSpans(0, source.length, CharacterStyle::class.java).forEach { span ->
            val start = source.getSpanStart(span).coerceAtMost(text.length)
            val end = source.getSpanEnd(span).coerceAtMost(text.length)
            if (span is URLSpan) {
                linked.set(start, end)
                // Android matches schemes by case, and "HTTPS://" opens nothing.
                val uri = span.url.toUri().normalizeScheme()
                if (uri.scheme in listOf("https", "http", "mumble"))
                    addLink(LinkAnnotation.Url(uri.toString(), linkStyle), start, end)
            } else {
                styleOf(span)?.let { addStyle(it, start, end) }
            }
        }
        webAddresses(text)
            .filter { linked.nextSetBit(it.first) !in it }
            .forEach {
                addLink(LinkAnnotation.Url(text.substring(it), linkStyle), it.first, it.last + 1)
            }
    }
}

private fun styleOf(span: CharacterStyle): SpanStyle? =
    when (span) {
        is StyleSpan ->
            SpanStyle(
                fontWeight = FontWeight.Bold.takeIf { span.style and Typeface.BOLD != 0 },
                fontStyle = FontStyle.Italic.takeIf { span.style and Typeface.ITALIC != 0 },
            )
        is StrikethroughSpan -> SpanStyle(textDecoration = TextDecoration.LineThrough)
        is TypefaceSpan ->
            SpanStyle(fontFamily = FontFamily.Monospace).takeIf { span.family == "monospace" }
        else -> null
    }

private fun decodeSharedImage(source: String, key: String): Bitmap? =
    runCatching {
            val bytes = dataImageBytes(source)
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@runCatching null
            val options =
                BitmapFactory.Options().apply {
                    inSampleSize =
                        sampleSizeFor(bounds.outWidth, bounds.outHeight, LONGEST_IMAGE_SIDE)
                }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        }
        .getOrNull()
        ?.also { decodedImages.put(key, it) }

@Composable
fun RichMessage(html: String, color: Color = LocalPalette.current.body) {
    val context = LocalContext.current
    val parsedInline =
        remember(html, color) {
            if (html.length <= INLINE_PARSE_CHARACTERS) annotatedMessage(html, color) else null
        }
    val parsedInBackground by
        produceState<AnnotatedString?>(null, html, color) {
            value = null
            if (parsedInline == null)
                value = withContext(Dispatchers.Default) { annotatedMessage(html, color) }
        }
    val annotated = parsedInline ?: parsedInBackground
    if (annotated != null && annotated.isNotBlank())
        Text(annotated, color = color, style = MaterialTheme.typography.bodyLarge)
    val images = remember(html) { imageSources(html) }
    images.forEach { src ->
        if (src.startsWith("data:image/") && src.length < 3 * 1024 * 1024) {
            val key = remember(src) {
                val digest = MessageDigest.getInstance("SHA-256").digest(src.toByteArray())
                Base64.getEncoder().encodeToString(digest)
            }
            val bitmap by
                produceState<Bitmap?>(decodedImages[key], key) {
                    value =
                        decodedImages[key] ?: withContext(Dispatchers.IO) { decodeSharedImage(src, key) }
                }
            bitmap?.let {
                Image(
                    it.asImageBitmap(),
                    "Shared image",
                    Modifier.fillMaxWidth().heightIn(max = 260.dp).clip(MaterialTheme.shapes.small),
                )
            }
        } else if (src.toUri().scheme in listOf("http", "https")) {
            TextButton(
                onClick = {
                    bestEffort { context.startActivity(Intent(Intent.ACTION_VIEW, src.toUri())) }
                }
            ) {
                Text("Open shared image")
            }
        }
    }
}
