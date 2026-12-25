package com.alaarab.mutter.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

private fun storageKey(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    return (store.getKey("mutter-storage", null) as? SecretKey)
        ?: KeyGenerator.getInstance("AES", "AndroidKeyStore")
            .apply {
                init(
                    KeyGenParameterSpec.Builder(
                            "mutter-storage",
                            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                        )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .build()
                )
            }
            .generateKey()
}

class AppStore internal constructor(private val context: Context, keyProvider: () -> SecretKey) {
    constructor(context: Context) : this(context, ::storageKey)

    private val key by lazy(keyProvider)
    @Volatile var readOnly = false
        private set
    private val mutableRecoveryNotice = MutableStateFlow<String?>(null)
    val recoveryNotice = mutableRecoveryNotice.asStateFlow()
    private val saved = loadSaved()
    private var data = saved.data
    private val mutableSettings = MutableStateFlow(saved.settings)
    val settings = mutableSettings.asStateFlow()
    var onVoiceModeChange: () -> Unit = {}
    private val mutableServers = MutableStateFlow(saved.servers)
    val servers = mutableServers.asStateFlow()
    private val mutableIdentities = MutableStateFlow(saved.identities)
    val identities = mutableIdentities.asStateFlow()

    private class Saved(
        val data: JSONObject,
        val settings: Settings,
        val servers: List<Server>,
        val identities: List<IdentityInfo>,
    )

    private fun parseSaved(data: JSONObject) =
        Saved(
            data,
            readSettings(data.optJSONObject("settings") ?: JSONObject()),
            data.optJSONArray("servers").objects().map(::readServer),
            data.optJSONArray("identities").objects().map {
                IdentityInfo(it.getString("id"), it.getString("name"), it.getString("fingerprint"))
            },
        )

    private fun loadSaved(): Saved =
        try {
            parseSaved(
                read("settings")?.let { JSONObject(it.toString(Charsets.UTF_8)) } ?: JSONObject()
            ).also { readOnly = false }
        } catch (error: Exception) {
            if (error is AEADBadTagException || error is IncompleteFile || error is JSONException) {
                readOnly = false
                setAsideUnreadable("settings")
                // Without its key, the old default identity would fail every connection.
                if (runCatching { identity("default") }.exceptionOrNull() is AEADBadTagException)
                    setAsideUnreadable("identity-default")
                mutableRecoveryNotice.value =
                    "Mutter couldn't read its saved servers and settings, so it started fresh. The unreadable copy is kept on this device."
            } else {
                readOnly = true
                mutableRecoveryNotice.value =
                    "Saved data is temporarily unavailable. Unlock your device and try again. Your files have been kept."
            }
            parseSaved(JSONObject())
        }

    @Synchronized
    fun retryLoad(): Boolean {
        if (!readOnly) return true
        val previousNotice = mutableRecoveryNotice.value
        val restored = loadSaved()
        if (readOnly) return false
        data = restored.data
        mutableSettings.value = restored.settings
        mutableServers.value = restored.servers
        mutableIdentities.value = restored.identities
        if (mutableRecoveryNotice.value == previousNotice) mutableRecoveryNotice.value = null
        return true
    }

    /** For a device whose secure storage never recovers. The saved files stay on it. */
    @Synchronized
    fun startFresh() {
        if (!readOnly) return
        setAsideUnreadable("settings")
        setAsideUnreadable("identity-default")
        readOnly = false
        mutableRecoveryNotice.value = null
    }

    private fun setAsideUnreadable(name: String) {
        val stamp = System.currentTimeMillis()
        val current = File(context.filesDir, "$name.enc")
        val previous = File(context.filesDir, "$name.enc.bak")
        if (previous.exists()) previous.renameTo(File(context.filesDir, "$name.enc.bak.unreadable-$stamp"))
        if (current.exists()) current.renameTo(File(context.filesDir, "$name.enc.unreadable-$stamp"))
    }

    fun dismissRecoveryNotice() {
        mutableRecoveryNotice.value = null
    }

    @Synchronized
    fun saveSettings(value: Settings) {
        persist(nextSettings = value)
    }

    @Synchronized
    fun updateSettings(change: (Settings) -> Settings) {
        val next = change(settings.value)
        if (next != settings.value) persist(nextSettings = next)
    }

    @Synchronized
    fun saveServer(value: Server) {
        require(value.host.isNotBlank() && value.port in 1..65535 && value.username.isNotBlank())
        // Joining a saved server changes nothing, and must work when storage is full.
        if (value in servers.value) return
        persist(nextServers = servers.value.filterNot { it.id == value.id } + value)
    }

    @Synchronized
    fun markUsed(server: Server) {
        val saved = servers.value.find { it.id == server.id && it.sameEndpoint(server) } ?: return
        saveServer(saved.copy(lastUsed = System.currentTimeMillis()))
    }

    @Synchronized
    fun trustFingerprint(server: Server, fingerprint: String) {
        persist(nextServers = withTrustedFingerprint(servers.value, server, fingerprint))
    }

    @Synchronized
    fun deleteServer(id: String) {
        persist(nextServers = servers.value.filterNot { it.id == id })
    }

    @Synchronized
    fun addIdentity(info: IdentityInfo, bytes: ByteArray) {
        write("identity-${info.id}", bytes)
        persist(nextIdentities = identities.value.filterNot { it.id == info.id } + info)
    }

    fun identity(id: String) = read("identity-$id")

    @Synchronized
    fun deleteIdentity(id: String) {
        require(servers.value.none { it.identity == id }) {
            "This identity is used by a saved server."
        }
        persist(nextIdentities = identities.value.filterNot { it.id == id })
        AtomicFile(File(context.filesDir, "identity-$id.enc")).delete()
    }

    private fun persist(
        nextSettings: Settings = settings.value,
        nextServers: List<Server> = servers.value,
        nextIdentities: List<IdentityInfo> = identities.value,
    ) {
        val updated = JSONObject(data.toString())
        updated.put("servers", JSONArray(nextServers.map { serverJson(it) }))
        updated.put("settings", settingsJson(nextSettings))
        updated.put(
            "identities",
            JSONArray(
                nextIdentities.map {
                    JSONObject()
                        .put("id", it.id)
                        .put("name", it.name)
                        .put("fingerprint", it.fingerprint)
                }
            ),
        )
        write("settings", updated.toString().toByteArray(Charsets.UTF_8))
        data = updated
        if (nextSettings.voiceMode != settings.value.voiceMode) onVoiceModeChange()
        mutableSettings.value = nextSettings
        mutableServers.value = nextServers
        mutableIdentities.value = nextIdentities
    }

    private class IncompleteFile : IOException("Stored data is incomplete")

    private fun read(name: String): ByteArray? {
        val file = AtomicFile(File(context.filesDir, "$name.enc"))
        if (!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists()) return null
        val bytes = file.readFully()
        if (bytes.size < 29) throw IncompleteFile()
        return retryingKeystore {
            Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
                doFinal(bytes.copyOfRange(12, bytes.size))
            }
        }
    }

    private fun encrypted(bytes: ByteArray): ByteArray =
        try {
            retryingKeystore {
                val cipher =
                    Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
                cipher.iv + cipher.doFinal(bytes)
            }
        } catch (error: Exception) {
            // To whoever is saving, this is the same as a full disk.
            throw IOException("This device could not encrypt the change.", error)
        }

    private fun write(name: String, bytes: ByteArray) {
        if (readOnly) throw IOException("Saved data is temporarily unavailable.")
        val encrypted = encrypted(bytes)
        val file = AtomicFile(File(context.filesDir, "$name.enc"))
        val output = file.startWrite()
        try {
            output.write(encrypted)
            file.finishWrite(output)
        } catch (error: Throwable) {
            file.failWrite(output)
            throw error
        }
    }

    private fun readServer(v: JSONObject) =
        Server(
            v.getString("id"),
            v.optString("name"),
            v.getString("host"),
            v.optInt("port", 64738),
            v.optString("username"),
            v.optString("password"),
            v.optJSONArray("tokens").strings(),
            v.optString("fingerprint"),
            v.optString("identity", "default"),
            v.optBoolean("favorite"),
            v.optLong("lastUsed"),
        )

    private fun serverJson(s: Server) =
        JSONObject()
            .put("id", s.id)
            .put("name", s.name)
            .put("host", s.host)
            .put("port", s.port)
            .put("username", s.username)
            .put("password", s.password)
            .put("tokens", JSONArray(s.tokens))
            .put("fingerprint", s.fingerprint)
            .put("identity", s.identity)
            .put("favorite", s.favorite)
            .put("lastUsed", s.lastUsed)

    private fun readSettings(v: JSONObject) =
        Settings(
            v.optString("theme", "carbon"),
            v.optString("appearance", "system"),
            v.optString("voiceMode", "ptt"),
            v.optInt("bitrate", 40000),
            v.optDouble("threshold", .035).toFloat(),
            v.optBoolean("noiseSuppression", true),
            v.optBoolean("echoCancellation", true),
            v.optBoolean("autoGain", true),
            v.optBoolean("speaker"),
            v.optBoolean("hideEmpty"),
            v.optBoolean("keepAwake"),
            v.optString("stun", "stun:stun.l.google.com:19302"),
            v.optString("turn"),
            v.optString("turnUser"),
            v.optString("turnPassword"),
            v.optString("defaultUsername"),
            v.optBoolean("selfMute"),
            v.optBoolean("selfDeaf"),
        )

    private fun settingsJson(v: Settings) =
        JSONObject()
            .put("theme", v.theme)
            .put("appearance", v.appearance)
            .put("voiceMode", v.voiceMode)
            .put("bitrate", v.bitrate)
            .put("threshold", v.threshold)
            .put("noiseSuppression", v.noiseSuppression)
            .put("echoCancellation", v.echoCancellation)
            .put("autoGain", v.autoGain)
            .put("speaker", v.speaker)
            .put("hideEmpty", v.hideEmpty)
            .put("keepAwake", v.keepAwake)
            .put("stun", v.stun)
            .put("turn", v.turn)
            .put("turnUser", v.turnUser)
            .put("turnPassword", v.turnPassword)
            .put("defaultUsername", v.defaultUsername)
            .put("selfMute", v.selfMute)
            .put("selfDeaf", v.selfDeaf)
}

private const val KEYSTORE_RETRIES = 3

/**
 * The Android Keystore fails for a moment now and then, and giving up would set aside intact
 * servers and settings. A bad tag is final: the data or its key has changed.
 */
internal fun <T> retryingKeystore(pauseMillis: Long = 150, action: () -> T): T {
    repeat(KEYSTORE_RETRIES) {
        try {
            return action()
        } catch (error: AEADBadTagException) {
            throw error
        } catch (_: GeneralSecurityException) {} catch (_: ProviderException) {}
        Thread.sleep(pauseMillis)
    }
    return action()
}

private fun JSONArray?.objects() =
    if (this == null) emptyList() else (0 until length()).map { getJSONObject(it) }

private fun JSONArray?.strings() =
    if (this == null) emptyList() else (0 until length()).map { getString(it) }
