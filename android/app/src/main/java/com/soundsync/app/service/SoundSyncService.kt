package com.soundsync.app.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjectionManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import com.soundsync.app.MainActivity
import com.soundsync.app.network.ClientState
import com.soundsync.app.network.DiscoveredHost
import com.soundsync.app.network.DiscoveryManager
import com.soundsync.app.network.HostState
import com.soundsync.app.network.SoundSyncClientEngine
import com.soundsync.app.network.SoundSyncHostEngine
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

object SoundSyncBus {
    private val _clientState = MutableStateFlow(ClientState())
    val clientState: StateFlow<ClientState> = _clientState.asStateFlow()

    private val _hostState = MutableStateFlow(HostState())
    val hostState: StateFlow<HostState> = _hostState.asStateFlow()

    private val _discoveredHosts = MutableStateFlow<List<DiscoveredHost>>(emptyList())
    val discoveredHosts: StateFlow<List<DiscoveredHost>> = _discoveredHosts.asStateFlow()

    private val _spectrum = MutableStateFlow(List(24) { 0.04f })
    val spectrum: StateFlow<List<Float>> = _spectrum.asStateFlow()

    internal var serviceRef: SoundSyncService? = null

    fun updateClient(s: ClientState) { _clientState.value = s }
    fun updateHost(s: HostState) { _hostState.value = s }
    fun updateDiscovered(list: List<DiscoveredHost>) { _discoveredHosts.value = list }
    fun updateSpectrum(bars: List<Float>) { _spectrum.value = bars }
}

class SoundSyncService : Service() {

    companion object {
        const val CHANNEL_ID = "soundsync_channel"
        const val NOTIF_ID = 1001

        const val ACTION_START_CLIENT = "com.soundsync.START_CLIENT"
        const val ACTION_STOP_CLIENT = "com.soundsync.STOP_CLIENT"
        const val ACTION_TOGGLE_MUTE = "com.soundsync.TOGGLE_MUTE"
        const val ACTION_TOGGLE_MIC = "com.soundsync.TOGGLE_MIC"
        const val ACTION_START_HOST = "com.soundsync.START_HOST"
        const val ACTION_STOP_HOST = "com.soundsync.STOP_HOST"
        const val ACTION_RESCAN = "com.soundsync.RESCAN"

        const val EXTRA_URL = "url"
        const val EXTRA_PIN = "pin"
        const val EXTRA_DEVICE_NAME = "device_name"
        const val EXTRA_ROOM_NAME = "room_name"
        const val EXTRA_SOURCE_MODE = "source_mode"
        const val EXTRA_PRESET_ID = "preset_id"
        const val EXTRA_PROJ_CODE = "proj_code"
        const val EXTRA_PROJ_DATA = "proj_data"

        fun ensureDiscoveryRunning(ctx: Context) {
            val i = Intent(ctx, SoundSyncService::class.java).apply { action = ACTION_RESCAN }
            ctx.startService(i)
        }
    }

    lateinit var clientEngine: SoundSyncClientEngine
        private set
    lateinit var hostEngine: SoundSyncHostEngine
        private set
    private lateinit var discoveryManager: DiscoveryManager

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onCreate() {
        super.onCreate()
        SoundSyncBus.serviceRef = this
        createNotificationChannel()

        clientEngine = SoundSyncClientEngine(
            onState = { s ->
                SoundSyncBus.updateClient(s)
                refreshNotification()
            },
            onSpectrum = { bars ->
                if (!hostEngine.getState().running) SoundSyncBus.updateSpectrum(bars)
            }
        )

        hostEngine = SoundSyncHostEngine(
            onState = { s ->
                SoundSyncBus.updateHost(s)
                refreshNotification()
            },
            onSpectrum = { bars ->
                if (hostEngine.getState().running) SoundSyncBus.updateSpectrum(bars)
            }
        )

        hostEngine.anywhere.files=filesDir
        hostEngine.playerHtml=assets.open("player.html").bufferedReader().use{it.readText()}
        clientEngine.lookup={id->SoundSyncBus.discoveredHosts.value.firstOrNull{it.roomId==id&&id.isNotEmpty()}?.key}
        discoveryManager = DiscoveryManager(this) { list ->
            SoundSyncBus.updateDiscovered(list)
        }
        discoveryManager.start()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_RESCAN -> {
                discoveryManager.probeNow()
            }
            ACTION_START_CLIENT -> {
                val url = intent.getStringExtra(EXTRA_URL) ?: ""
                val pin = intent.getStringExtra(EXTRA_PIN) ?: ""
                val devName = intent.getStringExtra(EXTRA_DEVICE_NAME) ?: Build.MODEL
                hostEngine.stop()
                discoveryManager.start()
                acquireLocks()
                promoteForeground(includeMic = false, includeMediaProjection = false)
                clientEngine.connect(url, pin, devName)
            }
            ACTION_STOP_CLIENT -> {
                clientEngine.disconnect()
                releaseLocksIfIdle()
                stopForegroundIfIdle()
            }
            ACTION_TOGGLE_MUTE -> {
                val cur = clientEngine.getState()
                clientEngine.setOptions(muted = !cur.muted)
            }
            ACTION_TOGGLE_MIC -> {
                val cur = clientEngine.getState()
                if (cur.micSending) {
                    clientEngine.stopMicSend()
                } else {
                    promoteForeground(includeMic = true, includeMediaProjection = false)
                    clientEngine.startMicSend()
                }
            }
            ACTION_START_HOST -> {
                clientEngine.disconnect()
                discoveryManager.stop()
                val roomName = intent.getStringExtra(EXTRA_ROOM_NAME) ?: Build.MODEL
                val pin = intent.getStringExtra(EXTRA_PIN) ?: ""
                val sourceMode = intent.getStringExtra(EXTRA_SOURCE_MODE) ?: "mic"
                val presetId = intent.getStringExtra(EXTRA_PRESET_ID) ?: "adpcm_48k_stereo"
                val projCode = intent.getIntExtra(EXTRA_PROJ_CODE, 0)
                @Suppress("DEPRECATION")
                val projData = intent.getParcelableExtra<Intent>(EXTRA_PROJ_DATA)

                acquireLocks()
                val isInternal = sourceMode == "internal" && projCode != 0 && projData != null
                promoteForeground(includeMic = !isInternal, includeMediaProjection = isInternal)

                val projection = if (isInternal && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                    mpm.getMediaProjection(projCode, projData!!)
                } else null

                hostEngine.start(roomName, pin, sourceMode, presetId, projection)
            }
            ACTION_STOP_HOST -> {
                hostEngine.stop()
                discoveryManager.start()
                releaseLocksIfIdle()
                stopForegroundIfIdle()
            }
        }
        return START_NOT_STICKY
    }

    private fun promoteForeground(includeMic: Boolean, includeMediaProjection: Boolean) {
        val notif = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            var fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            if (includeMic && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            if (includeMediaProjection) {
                fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            }
            startForeground(NOTIF_ID, notif, fgsType)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    private var lastNotification=0L
    private val cleanup=android.os.Handler(android.os.Looper.getMainLooper())
    private val idle=Runnable {releaseLocksIfIdle();stopForegroundIfIdle()}
    private fun refreshNotification() {
        if(!::hostEngine.isInitialized)return
        val c = clientEngine.getState()
        val h = hostEngine.getState()
        if (!c.connected && !c.connecting && !h.running){cleanup.removeCallbacks(idle);cleanup.postDelayed(idle,800);return}
        if(System.currentTimeMillis()-lastNotification<700)return
        lastNotification=System.currentTimeMillis()
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_ID, buildNotification())
    }

    private fun buildNotification(): Notification {
        val c = clientEngine.getState()
        val h = hostEngine.getState()

        val title = when {
            h.running -> "Sound Sync Host · ${h.roomName}"
            c.connected -> "Sound Sync · ${c.roomName}"
            c.connecting -> "Sound Sync · Connecting..."
            else -> "Sound Sync Active"
        }
        val text = when {
            c.micSending -> "Microphone live · ${c.transport}"
            h.running && h.sourceMode=="mic" -> "Microphone live · ${h.clients.size} listeners"
            h.running -> "${h.clients.size} device(s) connected on ${h.localIp}"
            c.connected -> "${c.transport} · ${c.rttMs}ms ping"
            else -> "Tap to open controls"
        }

        val openIntent = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_lock_silent_mode_off)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)

        if (c.connected || c.connecting) {
            val mutePi = PendingIntent.getService(
                this, 1,
                Intent(this, SoundSyncService::class.java).apply { action = ACTION_TOGGLE_MUTE },
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
            val stopPi = PendingIntent.getService(
                this, 2,
                Intent(this, SoundSyncService::class.java).apply { action = ACTION_STOP_CLIENT },
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
            builder.addAction(0, if (c.muted) "Unmute" else "Mute", mutePi)
            builder.addAction(0, "Disconnect", stopPi)
        } else if (h.running) {
            val stopPi = PendingIntent.getService(
                this, 3,
                Intent(this, SoundSyncService::class.java).apply { action = ACTION_STOP_HOST },
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
            builder.addAction(0, "Stop Host", stopPi)
        }

        return builder.build()
    }

    private fun stopForegroundIfIdle() {
        val c = clientEngine.getState()
        val h = hostEngine.getState()
        if (!c.connected && !c.connecting && !h.running) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        }
    }

    private fun acquireLocks() {
        if (wakeLock == null) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SoundSync::AudioWakeLock").apply {
                setReferenceCounted(false)
                acquire(6 * 60 * 60 * 1000L)
            }
        }
        if (wifiLock == null) {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wm.createWifiLock(mode, "SoundSync::WifiLock").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
    }

    private fun releaseLocksIfIdle() {
        val c = clientEngine.getState()
        val h = hostEngine.getState()
        if (!c.connected && !c.connecting && !h.running) {
            try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
            wakeLock = null
            try { if (wifiLock?.isHeld == true) wifiLock?.release() } catch (_: Exception) {}
            wifiLock = null
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID,
                "Sound Sync Audio Stream",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps live audio streaming active in background"
            }
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(ch)
        }
    }

    override fun onDestroy() {
        clientEngine.disconnect()
        hostEngine.stop()
        discoveryManager.stop()
        releaseLocksIfIdle()
        cleanup.removeCallbacksAndMessages(null)
        SoundSyncBus.serviceRef = null
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
