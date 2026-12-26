package com.alaarab.mutter

import android.Manifest
import android.app.*
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.alaarab.mutter.data.SessionState
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

class VoiceService : Service() {
    private val app
        get() = application as MutterApplication

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var wakeLock: PowerManager.WakeLock? = null
    private var media: MediaSession? = null
    private var startedAudio = false
    private var servedGeneration: Long? = null
    private var foregroundIncludesScreenCapture = false
    private val networks =
        object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = app.client.networkReturned()
        }
    private val messageHandler: (com.alaarab.mutter.data.ChatMessage) -> Unit = { message ->
        showMessageNotification(message)
    }
    private val endHandler: (String) -> Unit = { reason -> showEndNotification(reason) }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(
            NotificationChannel("voice", "Voice connection", NotificationManager.IMPORTANCE_LOW)
        )
        notifications.createNotificationChannel(
            NotificationChannel("messages", "Chat messages", NotificationManager.IMPORTANCE_DEFAULT)
        )
        notifications.createNotificationChannel(
            NotificationChannel("ended", "Ended calls", NotificationManager.IMPORTANCE_DEFAULT)
        )
        notifications.cancel(END_NOTIFICATION)
        startCallForeground()
        wakeLock =
            getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "mutter:voice")
                .apply { acquire(12 * 60 * 60 * 1000L) }
        media =
            MediaSession(this, "Mutter").apply {
                setCallback(
                    object : MediaSession.Callback() {
                        override fun onPlay() {
                            app.client.mute(false)
                            app.audio.reclaimFocus()
                        }

                        override fun onPause() {
                            app.client.mute(true)
                        }

                        override fun onStop() {
                            app.disconnect()
                        }
                    }
                )
                isActive = true
            }
        app.client.onMessage = messageHandler
        app.client.onEnded = endHandler
        bestEffort {
            getSystemService(ConnectivityManager::class.java)
                .registerDefaultNetworkCallback(networks)
        }
        scope.launch {
            app.client.state
                .map { listOf(it.status, it.channel?.name, it.self?.selfMute, it.self?.selfDeaf) }
                .combine(app.client.flagsUnsaved) { summary, unsaved -> summary + unsaved }
                .combine(app.sharer.sharing) { summary, share -> summary + listOf(share) }
                .distinctUntilChanged()
                .collect {
                    val state = app.client.state.value
                    if (state.status == "disconnected") {
                        stopSelf()
                        return@collect
                    }
                    servedGeneration = app.client.generation
                    if (state.connected && !startedAudio) {
                        startedAudio = true
                        app.audio.start()
                    }
                    if (!state.connected && startedAudio) {
                        startedAudio = false
                        app.audio.stop()
                        app.shares.reset()
                    }
                    if (foregroundIncludesScreenCapture && app.sharer.sharing.value == null)
                        startCallForeground(includeScreenCapture = false)
                    notifications.notify(1, notification(state))
                    media?.setPlaybackState(
                        PlaybackState.Builder()
                            .setActions(
                                PlaybackState.ACTION_PLAY or
                                    PlaybackState.ACTION_PAUSE or
                                    PlaybackState.ACTION_STOP
                            )
                            .setState(
                                if (state.self?.selfMute == true) PlaybackState.STATE_PAUSED
                                else PlaybackState.STATE_PLAYING,
                                PlaybackState.PLAYBACK_POSITION_UNKNOWN,
                                1f,
                            )
                            .build()
                    )
                }
        }
    }

    private fun showMessageNotification(message: com.alaarab.mutter.data.ChatMessage) {
        if (message.own || message.direct == null) return
        val text =
            android.text.Html.fromHtml(
                    message.html.take(MESSAGE_PREVIEW_SOURCE_CHARACTERS),
                    android.text.Html.FROM_HTML_MODE_COMPACT,
                )
                .toString()
                // What is left of an image.
                .replace("\uFFFC", "")
                .ifBlank { "Photo" }
        val notice =
            NotificationCompat.Builder(this, "messages")
                .setSmallIcon(R.drawable.notification_mark)
                .setContentTitle(message.name)
                .setContentText(text.take(200))
                .setContentIntent(openApp())
                .setAutoCancel(true)
                .build()
        getSystemService(NotificationManager::class.java)
            .notify(100 + message.sender.hashCode(), notice)
    }

    /** For a call that ended by itself. On its own screen the app says so. */
    private fun showEndNotification(reason: String) {
        val process = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(process)
        if (process.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND)
            return
        val server = app.client.state.value.server
        val notice =
            NotificationCompat.Builder(this, "ended")
                .setSmallIcon(R.drawable.notification_mark)
                .setContentTitle("Disconnected from ${server?.name?.ifBlank { server.host }}")
                .setContentText(reason.take(200))
                .setContentIntent(openApp())
                .setAutoCancel(true)
                .build()
        getSystemService(NotificationManager::class.java).notify(END_NOTIFICATION, notice)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            null -> startCallForeground()
            "microphone" -> {
                if (app.client.state.value.connected && !app.audio.hasMicrophone) {
                    startCallForeground()
                    app.audio.restart()
                }
            }
            "mute" -> app.client.mute(true)
            "unmute" -> {
                app.client.mute(false)
                app.audio.reclaimFocus()
            }
            "deafen" -> app.client.deafen(true)
            "undeafen" -> app.client.deafen(false)
            "disconnect" -> app.disconnect()
            SHARE_SCREEN_ACTION -> startScreenShare(intent)
            STOP_SCREEN_SHARE_ACTION -> app.sharer.stop()
        }
        return START_NOT_STICKY
    }

    private fun startScreenShare(intent: Intent) {
        val permission =
            if (Build.VERSION.SDK_INT >= 33)
                intent.getParcelableExtra(SCREEN_PERMISSION_EXTRA, Intent::class.java)
            else @Suppress("DEPRECATION") intent.getParcelableExtra(SCREEN_PERMISSION_EXTRA)
        if (permission == null || !app.client.state.value.connected) return
        startCallForeground(includeScreenCapture = true)
        if (!app.sharer.startProjection(permission)) startCallForeground(includeScreenCapture = false)
    }

    private fun startCallForeground(includeScreenCapture: Boolean = app.sharer.isSharing) {
        val microphone =
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
        val microphoneType =
            if (microphone && Build.VERSION.SDK_INT >= 30)
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            else 0
        val screenCaptureType =
            if (includeScreenCapture) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0
        ServiceCompat.startForeground(
            this,
            1,
            notification(app.client.state.value),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or microphoneType or screenCaptureType,
        )
        foregroundIncludesScreenCapture = includeScreenCapture
    }

    private fun openApp() =
        PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    private fun action(name: String) =
        PendingIntent.getService(
            this,
            name.hashCode(),
            Intent(this, VoiceService::class.java).setAction(name),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    private fun notification(state: SessionState): Notification =
        NotificationCompat.Builder(this, "voice")
            .setSmallIcon(R.drawable.notification_mark)
            .setContentTitle(state.channel?.name ?: "Mutter")
            .setContentText(
                if (app.client.flagsUnsaved.value) "Mute settings not saved. Open Mutter to retry."
                else if (state.connected) state.server?.name?.ifBlank { state.server.host }
                else state.status.replaceFirstChar { it.uppercase() }
            )
            .setContentIntent(openApp())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .apply {
                if (state.self?.selfMute == true) addAction(0, "Unmute", action("unmute"))
                else addAction(0, "Mute", action("mute"))
                if (state.self?.selfDeaf == true) addAction(0, "Undeafen", action("undeafen"))
                else addAction(0, "Deafen", action("deafen"))
                if (app.sharer.sharing.value != null)
                    addAction(0, "Stop sharing", action(STOP_SCREEN_SHARE_ACTION))
            }
            .addAction(0, "Disconnect", action("disconnect"))
            .build()

    override fun onDestroy() {
        scope.cancel()
        bestEffort {
            getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks)
        }
        if (app.client.onMessage === messageHandler) app.client.onMessage = {}
        if (app.client.onEnded === endHandler) app.client.onEnded = {}
        val served = servedGeneration
        if (served != null && served == app.client.generation) {
            app.sharer.stop()
            app.audio.stop()
            app.client.disconnect(onlyGeneration = served)
            app.shares.reset()
        }
        wakeLock?.let { if (it.isHeld) it.release() }
        media?.release()
        super.onDestroy()
    }

    companion object {
        private const val END_NOTIFICATION = 2
        private const val MESSAGE_PREVIEW_SOURCE_CHARACTERS = 65536
        const val SHARE_SCREEN_ACTION = "share-screen"
        const val STOP_SCREEN_SHARE_ACTION = "stop-screen-share"
        const val SCREEN_PERMISSION_EXTRA = "screen-permission"
    }
}
