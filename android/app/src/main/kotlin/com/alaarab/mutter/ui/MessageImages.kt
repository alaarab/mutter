package com.alaarab.mutter.ui

import java.net.URLDecoder
import java.util.Base64

private const val MAX_IMAGES_PER_MESSAGE = 8
private const val DEFAULT_IMAGE_LIMIT = 131072
private val imageTag = Regex("<img\\b[^<>]*>", RegexOption.IGNORE_CASE)
private val sourceAttribute = Regex("\\bsrc=[\"']([^\"'<>]+)[\"']", RegexOption.IGNORE_CASE)

fun withoutImages(html: String): String = html.replace(imageTag, "")

// Finding each tag before looking inside it keeps this linear: one pattern for both backtracks
// over the whole message when a tag never closes.
fun imageSources(html: String): List<String> =
    imageTag
        .findAll(html)
        .mapNotNull { tag -> sourceAttribute.find(tag.value)?.groupValues?.get(1) }
        .map { it.replace("&amp;", "&") }
        .take(MAX_IMAGES_PER_MESSAGE)
        .toList()

// The server parses messages over its text limit as XML, and refuses them if the tag stays open.
fun photoHtml(jpeg: ByteArray): String =
    "<img src=\"data:image/jpeg;base64,${Base64.getEncoder().encodeToString(jpeg)}\" alt=\"Photo\" />"

/** Mumble counts characters, and a limit of 0 means there is none. */
fun fitsTextLimit(html: String, limit: Int): Boolean = limit <= 0 || html.length <= limit

/** Without a server limit, photos shrink to the same size as on iPhone. */
fun photoLimit(serverLimit: Int): Int = if (serverLimit > 0) serverLimit else DEFAULT_IMAGE_LIMIT

// Desktop Mumble percent-encodes the base64 of the images it sends and breaks it into lines.
fun dataImageBytes(source: String): ByteArray {
    val data = source.substringAfter(',')
    val base64 =
        if ('%' in data) URLDecoder.decode(data.replace("+", "%2B"), Charsets.UTF_8.name())
        else data
    return Base64.getMimeDecoder().decode(base64)
}
