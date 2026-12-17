package com.soundsync.app.network

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Process
import com.soundsync.app.audio.SoundSyncCodec
import org.java_websocket.WebSocket
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max

data class ConnectedClientUi(
    val id: String,
    val name: String,
    val platform: String,
    val ip: String,
    val transport: String,
    val muted: Boolean,
    val micActive: Boolean, val pending:Boolean, val gain:Float, val delay:Int,val rtt:Int
)

data class HostPreset(
    val id: String,
    val label: String,
    val codec: Int,
    val sampleRate: Int,
    val channels: Int
)

val ANDROID_HOST_PRESETS = listOf(
    HostPreset("auto","Automatic",1,48000,2),
    HostPreset("opus","Opus",3,48000,2),
    HostPreset("adpcm_24k_stereo","Data saver",2,24000,2),
    HostPreset("adpcm_48k_stereo", "Balanced HD ADPCM 48kHz", SoundSyncCodec.CODEC_ADPCM, 48000, 2),
    HostPreset("pcm_48k_stereo", "Lossless PCM 48kHz (LAN)", SoundSyncCodec.CODEC_PCM, 48000, 2),
    HostPreset("adpcm_24k_mono", "Ultra-Saver 24kHz Mono", SoundSyncCodec.CODEC_ADPCM, 24000, 1)
)

data class HostState(
    val running: Boolean = false,
    val roomName: String = Build.MODEL,
    val sourceMode: String = "mic", // "mic" | "internal"
    val presetId: String = "adpcm_48k_stereo",
    val localIp: String = "127.0.0.1",
    val wsPort: Int = 48102,
    val webPort: Int = 48103,
    val clients: List<ConnectedClientUi> = emptyList(),
    val errorMessage: String? = null
)

class SoundSyncHostEngine(
    private val onState: (HostState) -> Unit,
    private val onSpectrum: (List<Float>) -> Unit
) {
    private class ClientSession(
        val id: String,
        val ws: WebSocket,
        var name: String = "Device",
        var platform: String = "unknown",
        var ip: String = "",
        var transport: String = "ws",
        var udpPort: Int = 0,
        var muted: Boolean = false,
        @Volatile var authenticated: Boolean = false,
        val session:SecureSession=SecureSession(),var pending:JSONObject?=null,var identity:String="",var gain:Float=1f,var delay:Int=0,var rtt:Int=0,
        var last:Long=System.currentTimeMillis(),
        var micActive: Boolean = false
    )

    private val clients = ConcurrentHashMap<WebSocket, ClientSession>()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()

    @Volatile private var state = HostState()
    private var wsServer: WebSocketServer? = null
    private var udpAudioSocket: DatagramSocket? = null
    private var udpRecvThread: Thread? = null
    private var discoverySocket: DatagramSocket? = null
    private var discoveryThread: Thread? = null
    private var beaconFuture: ScheduledFuture<*>? = null
    private var httpServerSocket: ServerSocket? = null
    private var httpThread: Thread? = null
    private var captureThread: Thread? = null
    private var mediaProjection: MediaProjection? = null
    private var clientAudioTrack: AudioTrack? = null

    private var roomPin = ""
    private var startClockMs = System.currentTimeMillis()
    private var seq = 0L
    private var meterCounter = 0

    fun getState(): HostState = state

    private fun updateState(transform: (HostState) -> HostState) {
        state = transform(state)
        onState(state)
    }

    private fun currentPreset(): HostPreset =
        ANDROID_HOST_PRESETS.first { it.id == (if(state.presetId=="opus"&&clients.values.any{c->c.platform=="web"})"adpcm_48k_stereo" else if(state.presetId=="auto") (if(anywhere.status=="connected"||clients.values.any { c->c.rtt>35||c.ws.hasBufferedData() }) "adpcm_24k_stereo" else "pcm_48k_stereo") else state.presetId) }

    fun start(
        roomName: String,
        pin: String,
        sourceMode: String,
        presetId: String,
        projection: MediaProjection? = null
    ) {
        stop()
        roomId=UUID.randomUUID().toString()
        roomPin = pin.trim()
        if(roomPin.length<8){fail("Use at least 8 characters");return}
        if(sourceMode=="internal"&&projection==null){fail("Internal audio permission required");return}
        projection?.registerCallback(object:MediaProjection.Callback(){
            override fun onStop(){if(mediaProjection===projection)scheduler.execute {if(mediaProjection===projection)fail("Audio sharing ended")}}
        },android.os.Handler(android.os.Looper.getMainLooper()))
        mediaProjection = projection
        startClockMs = System.currentTimeMillis()
        seq = 0L

        val primaryIp = NetworkHelpers.getLocalIpv4List().firstOrNull()?.ip ?: "127.0.0.1"
        updateState {
            HostState(
                running = true,
                roomName = roomName.ifBlank { Build.MODEL },
                sourceMode = sourceMode,
                presetId = presetId,
                localIp = primaryIp
            )
        }

        try {
            startWsServer()
            startUdpAudio()
            startDiscoveryResponder()
            startHttpWebFallback()
            startAudioCapture(sourceMode, projection)
        } catch (e: Exception) {
            stop()
            updateState { it.copy(errorMessage = e.message ?: "Failed to start Android Host") }
        }
    }

    var approval=false
    var masterMute=false
    var gain=1f
    var pinText:String get()=roomPin
        set(value){if(value.trim().length>=8&&roomPin!=value.trim()){
            roomPin=value.trim();trusted.clear();clients.keys.forEach { it.close(4001,"PIN changed") };clients.clear();emitClients()
        }}
    val anywhere=Anywhere()
    var playerHtml=""
    private val trusted=ConcurrentHashMap.newKeySet<String>()
    private val blocked=ConcurrentHashMap.newKeySet<String>()
    private val failures=ConcurrentHashMap<String,MutableList<Long>>()
    @Volatile private var roomId=""
    fun startAnywhere(alternate:Boolean){
        require(state.running && roomPin.length>=12){"Start a room with a 12-character PIN first"}
        anywhere.start(roomId,alternate)
    }
    private fun send(c:ClientSession,obj:JSONObject){
        runCatching { if(c.ws.isOpen)c.ws.send(c.session.seal(obj.toString().toByteArray())) }
    }
    fun manage(id:String,action:String,value:Float=0f){
        if(action=="clear"){trusted.clear();blocked.clear();return}
        if(action=="all"){clients.values.toList().forEach { kickClient(it.id) };return}
        val c=clients.values.find{it.id==id}?:return
        when(action){
            "approve","trust" -> {if(action=="trust")trusted.add(c.identity);c.pending?.let{hello(c,it,true)}}
            "block" -> {blocked.add(c.identity);trusted.remove(c.identity);kickClient(id)}
            "gain" -> {c.gain=value.coerceIn(0f,1.5f);sendGain(c)}
            "delay" -> {c.delay=value.toInt().coerceIn(-300,300);send(c,JSONObject().put("type","CALIBRATE").put("ms",c.delay))}
        }
        emitClients()
    }
    private fun sendGain(c:ClientSession)=send(c,JSONObject().put("type","SET_GAIN").put("gain",c.gain.toDouble()).put("muted",c.muted))
    private fun hello(c:ClientSession,msg:JSONObject,approved:Boolean=false){
        if(c.authenticated||c.pending!=null&&!approved)return
        c.identity=msg.optString("identity",c.ip).take(96)
        if(blocked.contains(c.identity)){kickClient(c.id);return}
        c.name=msg.optString("name","Device").take(40)
        c.platform=msg.optString("platform","unknown").take(16)
        if(approval&&!approved&&!trusted.contains(c.identity)){
            c.pending=msg;send(c,JSONObject().put("type","WAIT"));emitClients();return
        }
        c.pending=null
        val port=msg.optInt("udpPort",0)
        if(port in 1..65535&&msg.optString("preferTransport")!="ws"){c.udpPort=port;c.transport="udp"}
        val p=currentPreset()
        send(c,JSONObject().apply {
            put("type","WELCOME");put("roomId",roomId);put("clientId",c.id);put("roomName",state.roomName)
            put("direct",false);put("udpAudioPort",48101);put("transport",c.transport);put("gain",1);put("muted",false)
            put("hostClockMs",System.currentTimeMillis()-startClockMs)
            put("preset",JSONObject().put("id",p.id).put("codec",p.codec).put("channels",p.channels).put("sampleRate",p.sampleRate))
        })
        c.authenticated=true;emitClients()
    }
    private fun startWsServer(){
        val server=object:WebSocketServer(InetSocketAddress(48102)){
            override fun onOpen(conn:WebSocket, handshake:ClientHandshake){
                val ip=conn.remoteSocketAddress.address.hostAddress?:"unknown"
                val attempts=failures.getOrPut(ip){java.util.Collections.synchronizedList(mutableListOf())}
                synchronized(attempts){attempts.removeAll{System.currentTimeMillis()-it>60000}}
                if(attempts.size>=6){conn.close(4001,"Try again later");return}
                val c=ClientSession(UUID.randomUUID().toString(),conn,ip=ip)
                clients[conn]=c
                conn.send(JSONObject().put("type","CHALLENGE").put("pub",c.session.pub).toString())
            }
            override fun onClose(conn:WebSocket,code:Int,reason:String,remote:Boolean){ clients.remove(conn);emitClients() }
            override fun onMessage(conn:WebSocket,message:String){
                val c=clients[conn]?:return
                try{require(message.length<512);c.session.pair(JSONObject(message).getString("pub"),roomPin,true)}
                catch(e:Exception){conn.close(4001,"Invalid handshake")}
            }
            override fun onMessage(conn:WebSocket,message:ByteBuffer){
                val c=clients[conn]?:return
                try{
                    require(message.remaining() in 29..65536)
                    val plain=c.session.open(ByteArray(message.remaining()).also{message.get(it)})
                    c.last=System.currentTimeMillis()
                    if(plain[0].toInt()!=123){
                        if(c.authenticated&&c.micActive)SoundSyncCodec.parseAudioPacket(plain,plain.size)?.let{playIncomingClientAudio(it.pcm48Stereo)}
                        return
                    }
                    val msg=JSONObject(String(plain,Charsets.UTF_8))
                    if(msg.optString("type")=="HELLO"){hello(c,msg);return}
                    if(!c.authenticated)return
                    when(msg.optString("type")){
                        "PING" -> {c.rtt=msg.optInt("lastRttMs");send(c,JSONObject().put("type","PONG").put("t0",msg.getLong("t0")).put("t1",System.currentTimeMillis()-startClockMs));emitClients()}
                        "PREFER_TRANSPORT" -> {c.udpPort=0;c.transport="ws";emitClients()}
                        "MIC_STATUS" -> {c.micActive=msg.optBoolean("active");emitClients()}
                    }
                }catch(e:Exception){
                    if(!c.authenticated)failures[c.ip]?.add(System.currentTimeMillis())
                    conn.close(4001,"Check room PIN")
                }
            }
            override fun onError(conn:WebSocket?,ex:Exception){
                if(conn==null&&wsServer===this)scheduler.execute { fail(ex.message?:"Server error") }
            }
            override fun onStart(){}
        }
        server.isReuseAddr=true
        wsServer=server;server.start()
    }
    private fun fail(message:String){stop();updateState{it.copy(errorMessage=message)}}

    private fun startUdpAudio() {
        val sock = DatagramSocket(null).apply {
            reuseAddress = true
            bind(InetSocketAddress(48101))
        }
        udpAudioSocket = sock
        udpRecvThread = Thread({
            val buf = ByteArray(2048)
            val pkt = DatagramPacket(buf, buf.size)
            while (!sock.isClosed && state.running) {
                try {
                    pkt.length=buf.size; sock.receive(pkt)
                    if (pkt.length > 0 && pkt.data[0].toInt() == '{'.code) {
                        val msg = JSONObject(String(pkt.data, 0, pkt.length, Charsets.UTF_8))
                        if (msg.has("proof")) {
                            val cid = msg.optString("clientId")
                            clients.values.find { it.authenticated && it.id == cid }?.let { c ->
                                val proof=JSONObject(String(c.session.open(android.util.Base64.decode(msg.getString("proof"),2)),Charsets.UTF_8))
                                require(proof.optString("type")=="UDP_REGISTER" && proof.optString("clientId")==cid && !proof.optBoolean("p2p",false))
                                c.ip = pkt.address.hostAddress ?: c.ip
                                c.udpPort = pkt.port
                                c.transport = "udp"
                                emitClients()
                            }
                        }
                    }
                } catch (_: Exception) {
                    if (sock.isClosed) break
                }
            }
        }, "SoundSync-HostUdpRecv").apply { start() }
    }

    private fun startDiscoveryResponder() {
        val sock = try {
            DatagramSocket(null).apply {
                reuseAddress = true
                bind(InetSocketAddress(48100))
            }
        } catch (_: Exception) {
            DatagramSocket()
        }
        sock.broadcast = true
        discoverySocket = sock

        discoveryThread = Thread({
            val buf = ByteArray(1024)
            val pkt = DatagramPacket(buf, buf.size)
            while (!sock.isClosed && state.running) {
                try {
                    pkt.length=buf.size; sock.receive(pkt)
                    val txt = String(pkt.data, 0, pkt.length, Charsets.UTF_8).trim()
                    if (txt.startsWith("SOUNDSYNC_DISCOVER")) {
                        val ip = NetworkHelpers.getLocalIpv4List().firstOrNull()?.ip ?: state.localIp
                        val beacon = buildBeaconJson(ip).toByteArray(Charsets.UTF_8)
                        sock.send(DatagramPacket(beacon, beacon.size, pkt.address, pkt.port))
                    }
                } catch (_: Exception) {
                    if (sock.isClosed) break
                }
            }
        }, "SoundSync-HostDisc").apply { start() }

        beaconFuture = scheduler.scheduleAtFixedRate({
            if (!state.running) return@scheduleAtFixedRate
            clients.values.filter {System.currentTimeMillis()-it.last>(if(it.pending==null)15000 else 60000)}.forEach {it.ws.close()}
            val nets = NetworkHelpers.getLocalIpv4List()
            val primaryIp = nets.firstOrNull()?.ip ?: state.localIp
            if (primaryIp != state.localIp) {
                updateState { it.copy(localIp = primaryIp) }
            }
            val data = buildBeaconJson(primaryIp).toByteArray(Charsets.UTF_8)
            for (n in nets) {
                try {
                    sock.send(DatagramPacket(data, data.size, InetAddress.getByName(n.broadcast), 48100))
                } catch (_: Exception) {}
            }
        }, 100, 2000, TimeUnit.MILLISECONDS)
    }

    private fun buildBeaconJson(ip: String): String = JSONObject().apply {
        put("type", "SOUNDSYNC_HOST")
        put("app", "SoundSync")
        put("platform", "android")
        put("roomName", state.roomName)
        put("ip", ip)
        put("wsPort", 48102)
        put("udpPort", 48101)
        put("pinRequired", roomPin.isNotEmpty())
        put("protocol",2);put("roomId",roomId)
    }.toString()

    private fun startHttpWebFallback() {
        val srv = ServerSocket(48103)
        httpServerSocket = srv
        httpThread = Thread({
            while (!srv.isClosed && state.running) {
                try {
                    val s = srv.accept()
                    Thread {
                        try {
                            s.soTimeout=3000
                            val input=s.getInputStream()
                            val header=java.io.ByteArrayOutputStream()
                            var suffix=0
                            while(header.size()<16384&&suffix!=0x0d0a0d0a){
                                val b=input.read()
                                if(b<0)break
                                header.write(b);suffix=(suffix shl 8) or b
                            }
                            if(header.toString("US-ASCII").contains("Upgrade: websocket",true)){
                                val proxy=java.net.Socket("127.0.0.1",48102)
                                proxy.tcpNoDelay=true
                                s.soTimeout=30000;proxy.soTimeout=30000
                                proxy.getOutputStream().write(header.toByteArray())
                                Thread {
                                    try{input.copyTo(proxy.getOutputStream())}catch(_:Exception){}finally{runCatching{proxy.close()}}
                                }.start()
                                proxy.use { it.getInputStream().copyTo(s.getOutputStream()) }
                                return@Thread
                            }
                            val health=header.toString("US-ASCII").startsWith("GET /health ")
                            val content=if(health)JSONObject().put("app","SoundSync").put("ok",state.running).put("roomId",roomId).toString() else playerHtml
                            val type=if(health)"application/json" else "text/html"
                            val body = content.toByteArray(Charsets.UTF_8)
                            val hdr = "HTTP/1.1 200 OK\r\nContent-Type: $type; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                            s.getOutputStream().write(hdr.toByteArray(Charsets.UTF_8))
                            s.getOutputStream().write(body)
                            s.getOutputStream().flush()
                        } catch (_: Exception) {
                        } finally {
                            try { s.close() } catch (_: Exception) {}
                        }
                    }.start()
                } catch (_: Exception) {
                    if (srv.isClosed) break
                }
            }
        }, "SoundSync-MiniHttp").apply { start() }
    }

    @SuppressLint("MissingPermission")
    private fun startAudioCapture(sourceMode: String, projection: MediaProjection?) {
        captureThread = Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            val captureRate = 48000
            val captureCh = if (sourceMode == "internal") 2 else 1
            val chMask = if (captureCh == 2) AudioFormat.CHANNEL_IN_STEREO else AudioFormat.CHANNEL_IN_MONO
            val minBuf = AudioRecord.getMinBufferSize(captureRate, chMask, AudioFormat.ENCODING_PCM_16BIT)

            var opus:com.soundsync.app.audio.OpusStream?=null
            try{
            val recorder: AudioRecord = if (sourceMode == "internal" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && projection != null) {
                val cfg = AudioPlaybackCaptureConfiguration.Builder(projection)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                    .build()
                AudioRecord.Builder()
                    .setAudioFormat(
                        AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(captureRate)
                            .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
                            .build()
                    )
                    .setBufferSizeInBytes(max(minBuf, 960 * 4 * 2))
                    .setAudioPlaybackCaptureConfig(cfg)
                    .build()
            } else {
                AudioRecord(
                    MediaRecorder.AudioSource.MIC,
                    captureRate,
                    chMask,
                    AudioFormat.ENCODING_PCM_16BIT,
                    max(minBuf, 960 * 4)
                )
            }

            if (recorder.state != AudioRecord.STATE_INITIALIZED) {
                recorder.release();scheduler.execute { fail("Could not open Android audio capture") }
                return@Thread
            }

            val adpcmStates = arrayOf(SoundSyncCodec.AdpcmState(), SoundSyncCodec.AdpcmState())
            var silentStreak = 0
            recorder.startRecording()

            try {
                while (state.running) {
                    val preset = currentPreset()
                    val frameMs = if (preset.codec == SoundSyncCodec.CODEC_PCM) 5 else 20
                    val framesToRead = (captureRate * frameMs) / 1000
                    val raw = ShortArray(framesToRead * captureCh)

                    var readTotal = 0
                    while (readTotal < raw.size && state.running) {
                        val r = recorder.read(raw, readTotal, raw.size - readTotal)
                        if (r <= 0)error("Audio input stopped")
                        readTotal += r
                    }
                    if (!state.running || readTotal < raw.size) continue

                    if(masterMute)raw.fill(0) else if(gain!=1f)for(i in raw.indices)raw[i]=(raw[i]*gain).toInt().coerceIn(-32768,32767).toShort()
                    var maxAbs = 0
                    for (s in raw) {
                        val a = abs(s.toInt())
                        if (a > maxAbs) maxAbs = a
                    }
                    if (maxAbs <= 4) silentStreak++ else silentStreak = 0

                    meterCounter++
                    if (meterCounter % (40/frameMs)==0) {
                        onSpectrum(SoundSyncCodec.computeSpectrumBars(raw, captureCh))
                    }

                    if (clients.isEmpty()) {
                        seq++
                        continue
                    }

                    val targetPcm = SoundSyncCodec.convertPcmFormat(
                        raw, captureCh, captureRate, preset.channels, preset.sampleRate
                    )
                    val outFrames = targetPcm.size / preset.channels

                    val flags: Int
                    val payload: ByteArray
                    if (silentStreak >= 15) {
                        flags = SoundSyncCodec.FLAG_SILENCE
                        payload = ByteArray(0)
                    } else if(preset.codec==3){
                        flags=0
                        if(opus==null)opus=com.soundsync.app.audio.OpusStream(true)
                        payload=opus!!.process(SoundSyncCodec.pcmShortsToBytesLE(targetPcm)) ?: continue
                    } else if (preset.codec == SoundSyncCodec.CODEC_PCM) {
                        flags = 0
                        payload = SoundSyncCodec.pcmShortsToBytesLE(targetPcm)
                    } else {
                        flags = 0
                        payload = SoundSyncCodec.encodeImaAdpcm(targetPcm, preset.channels, adpcmStates)
                    }

                    val pkt = SoundSyncCodec.buildAudioPacket(
                        codec = preset.codec,
                        channels = preset.channels,
                        sampleRate = preset.sampleRate,
                        frameCount = outFrames,
                        seq = seq++,
                        timestampMs = System.currentTimeMillis() - startClockMs,
                        flags = flags,
                        payload = payload
                    )

                    for (c in clients.values) {
                        if (!c.authenticated || c.muted) continue
                        val record=c.session.seal(pkt)
                        if (c.transport == "udp" && c.udpPort > 0) {
                            try {
                                udpAudioSocket?.send(
                                    DatagramPacket(record, record.size, InetAddress.getByName(c.ip), c.udpPort)
                                )
                            } catch (_: Exception) {}
                        } else if (c.ws.isOpen) {
                            try {
                                if(!c.ws.hasBufferedData())c.ws.send(record)
                            } catch (_: Exception) {}
                        }
                    }
                }
            } finally {
                try { recorder.stop(); recorder.release() } catch (_: Exception) {}
            }
            }catch(e:Exception){if(state.running)scheduler.execute {fail(e.message?:"Capture failed. Try Balanced audio.")}}finally{opus?.close()}
        }, "SoundSync-HostCap").apply { start() }
    }

    private fun playIncomingClientAudio(pcm48Stereo: ShortArray) {
        if (clientAudioTrack == null) {
            val minBuf = AudioTrack.getMinBufferSize(
                48000, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_16BIT
            )
            clientAudioTrack = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build()
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(48000)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                        .build()
                )
                .setBufferSizeInBytes(max(minBuf, 960 * 4))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build().apply { play() }
        }
        clientAudioTrack?.write(pcm48Stereo, 0, pcm48Stereo.size, AudioTrack.WRITE_NON_BLOCKING)
    }

    fun setPreset(presetId: String) {
        updateState { it.copy(presetId = presetId) }
    }

    fun toggleClientMute(clientId:String){
        clients.values.find { it.id==clientId }?.let { it.muted=!it.muted;sendGain(it);emitClients() }
    }
    fun kickClient(clientId:String){
        clients.values.find { it.id==clientId }?.let { c->
            c.authenticated=false
            send(c,JSONObject().put("type","KICKED").put("reason","Disconnected by host"))
            clients.remove(c.ws);c.ws.close(1000,"Kicked");emitClients()
        }
    }

    private fun emitClients() {
        val list = clients.values.filter { it.authenticated||it.pending!=null }.map {
            ConnectedClientUi(
                id = it.id,
                name = it.name,
                platform = it.platform,
                ip = it.ip,
                transport = it.transport,
                muted = it.muted,
                micActive=it.micActive,pending=it.pending!=null,gain=it.gain,delay=it.delay,rtt=it.rtt
            )
        }
        updateState { it.copy(clients = list) }
    }

    fun stop() {
        anywhere.stop()
        updateState { it.copy(running = false, clients = emptyList()) }
        beaconFuture?.cancel(true)
        beaconFuture = null
        try { captureThread?.join(300) } catch (_: Exception) {}
        captureThread = null
        try { mediaProjection?.stop() } catch (_: Exception) {}
        mediaProjection = null
        for (c in clients.keys) {
            try { c.close(1000, "Host stopped") } catch (_: Exception) {}
        }
        clients.clear()
        try { wsServer?.stop(300) } catch (_: Exception) {}
        wsServer = null
        try { udpAudioSocket?.close() } catch (_: Exception) {}
        udpAudioSocket = null
        try { discoverySocket?.close() } catch (_: Exception) {}
        discoverySocket = null
        try { httpServerSocket?.close() } catch (_: Exception) {}
        httpServerSocket = null
        try {
            clientAudioTrack?.pause()
            clientAudioTrack?.flush()
            clientAudioTrack?.release()
        } catch (_: Exception) {}
        clientAudioTrack = null
        onSpectrum(List(24) { 0.04f })
    }

}
