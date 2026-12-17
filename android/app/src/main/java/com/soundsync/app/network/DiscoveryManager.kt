package com.soundsync.app.network

import android.content.Context
import android.net.wifi.WifiManager
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

data class DiscoveredHost(
    val key: String,
    val roomName: String,
    val ip: String,
    val wsPort: Int,
    val udpPort: Int,
    val platform: String,
    val pinRequired: Boolean,
    val clientsCount: Int,
    val roomId:String="",val lastSeenMs: Long
)

object NetworkHelpers {
    data class NetInfo(val ip: String, val broadcast: String, val label: String)

    fun getLocalIpv4List(): List<NetInfo> {
        val result = ArrayList<NetInfo>()
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return result
            while (interfaces.hasMoreElements()) {
                val nif = interfaces.nextElement()
                if (!nif.isUp || nif.isLoopback || nif.isVirtual) continue
                for (ia in nif.interfaceAddresses) {
                    val addr = ia.address
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (ip.startsWith("169.254.")) continue
                        val bcast = ia.broadcast?.hostAddress ?: "255.255.255.255"
                        result.add(NetInfo(ip, bcast, nif.displayName ?: nif.name))
                    }
                }
            }
        } catch (_: Exception) {}
        result.sortByDescending {
            when {
                it.label.contains("wlan", true) -> 100
                it.ip.startsWith("192.168.") -> 90
                it.ip.startsWith("10.") -> 80
                else -> 50
            }
        }
        return result
    }
}

class DiscoveryManager(
    private val context: Context,
    private val onHostsChanged: (List<DiscoveredHost>) -> Unit
) {
    companion object {
        const val DISCOVERY_PORT = 48100
    }

    private val hosts = ConcurrentHashMap<String, DiscoveredHost>()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private var scanFuture: ScheduledFuture<*>? = null
    private var listenThread: Thread? = null
    private var socket: DatagramSocket? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    @Volatile private var running = false

    fun start() {
        if (running) return
        running = true

        try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            multicastLock = wm?.createMulticastLock("SoundSyncDiscovery")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {}

        listenThread = Thread({
            try {
                val sock = try {
                    DatagramSocket(null).apply {
                        reuseAddress = true
                        soTimeout = 1200
                        bind(InetSocketAddress(DISCOVERY_PORT))
                    }
                } catch (_: Exception) {
                    DatagramSocket().apply {
                        soTimeout = 1200
                    }
                }
                sock.broadcast = true
                socket = sock

                val buf = ByteArray(2048)
                val pkt = DatagramPacket(buf, buf.size)
                while (running) {
                    try {
                        pkt.length=buf.size;sock.receive(pkt)
                        val text = String(pkt.data, 0, pkt.length, Charsets.UTF_8).trim()
                        if (text.startsWith("{")) {
                            val json = JSONObject(text)
                            if (json.optString("type") == "SOUNDSYNC_HOST") {
                                val ip = pkt.address.hostAddress ?: ""
                                val wsPort = json.optInt("wsPort", 48102)
                                if (ip.isNotEmpty()) {
                                    val key = "$ip:$wsPort"
                                    hosts[key] = DiscoveredHost(
                                        key = key,roomId=json.optString("roomId"),
                                        roomName = json.optString("roomName", "Sound Sync Host"),
                                        ip = ip,
                                        wsPort = wsPort,
                                        udpPort = json.optInt("udpPort", 48101),
                                        platform = json.optString("platform", "pc"),
                                        pinRequired = json.optBoolean("pinRequired", false),
                                        clientsCount = json.optInt("clientsCount", 0),
                                        lastSeenMs = System.currentTimeMillis()
                                    )
                                    emit()
                                }
                            }
                        }
                    } catch (_: java.net.SocketTimeoutException) {
                    } catch (_: Exception) {
                        if (!running) break
                    }
                }
            } catch (_: Exception) {}
        }, "SoundSync-DiscoveryListen").apply { start() }

        scanFuture = scheduler.scheduleAtFixedRate({
            probeNow()
            pruneExpired()
        }, 150, 2200, TimeUnit.MILLISECONDS)
    }

    fun probeNow() {
        val sock = socket ?: return
        val probe = "SOUNDSYNC_DISCOVER".toByteArray(Charsets.UTF_8)
        val targets = HashSet<String>()
        targets.add("255.255.255.255")
        for (net in NetworkHelpers.getLocalIpv4List()) {
            targets.add(net.broadcast)
        }
        for (target in targets) {
            try {
                val addr = InetAddress.getByName(target)
                sock.send(DatagramPacket(probe, probe.size, addr, DISCOVERY_PORT))
            } catch (_: Exception) {}
        }
    }

    private fun pruneExpired() {
        val now = System.currentTimeMillis()
        var changed = false
        val iter = hosts.entries.iterator()
        while (iter.hasNext()) {
            val e = iter.next()
            if (now - e.value.lastSeenMs > 8500) {
                iter.remove()
                changed = true
            }
        }
        if (changed) emit()
    }

    private fun emit() {
        val list = hosts.values.sortedBy { it.roomName.lowercase() }
        onHostsChanged(list)
    }

    fun stop() {
        running = false
        scanFuture?.cancel(true)
        scanFuture = null
        try { socket?.close() } catch (_: Exception) {}
        socket = null
        try {
            if (multicastLock?.isHeld == true) multicastLock?.release()
        } catch (_: Exception) {}
        multicastLock = null
    }
}
