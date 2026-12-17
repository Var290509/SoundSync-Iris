package com.soundsync.app.network

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.Build
import android.os.Process
import com.soundsync.app.audio.SoundSyncCodec
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

data class ClientState(
    val connected: Boolean = false,
    val connecting: Boolean = false,
    val targetUrl: String = "",
    val roomName: String = "",
    val transport: String = "Idle",
    val codecLabel: String = "--",
    val rttMs: Int = 0,
    val packetsLost:Long=0,
    val packetsReceived: Long = 0,
    val volume: Float = 1.0f,
    val muted: Boolean = false,
    val hostMuted: Boolean = false,
    val targetBufferMs: Int = 10,
    val syncOffsetMs: Int = 0,
    val micSending: Boolean = false,
    val errorMessage: String? = null
)

class SoundSyncClientEngine(
    private val onState: (ClientState) -> Unit,
    private val onSpectrum: (List<Float>) -> Unit
) {
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(15, TimeUnit.SECONDS)
        .build()

    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private var pingFuture: ScheduledFuture<*>? = null
    private var udpWatchdogFuture: ScheduledFuture<*>? = null

    private val stateLock = Any()
    @Volatile private var state = ClientState()
    @Volatile private var pktCounter = 0L
    @Volatile private var connectionGen = 0L
    private var lastMeterEmitMs = 0L
    private var ws: WebSocket? = null
    private var udpSocket: DatagramSocket? = null
    private var udpRecvThread: Thread? = null
    private var playThread: Thread? = null
    private var micThread: Thread? = null
    private var audioTrack: AudioTrack? = null

    private val jitterQueue = ConcurrentHashMap<Long, ShortArray>()
    @Volatile private var expectedSeq: Long? = null
    @Volatile private var bufferedSamples = 0
    @Volatile private var buffering = true
    @Volatile private var hostGain = 1.0f
    @Volatile private var gotUdpAudio = false
    @Volatile private var isInternetTunnel = false
    @Volatile private var clientId = ""
    @Volatile private var hostIp = ""
    @Volatile private var hostUdpPort = 48101

    fun getState(): ClientState = state

    private fun updateState(transform: (ClientState) -> ClientState) {
        synchronized(stateLock) {
            state = transform(state)
            onState(state)
        }
    }

    @Volatile private var session:SecureSession?=null
    @Volatile private var lastAudio=0L
    @Volatile private var pong=0L
    @Volatile private var clock:Long?=null
    @Volatile private var deadline=0L
    @Volatile private var extra=0.0
    @Volatile private var calibration=0
    var adaptive=true
    var direct=false
    @Volatile private var stunTx:ByteArray?=null
    var voiceProcessing=true
    var identity=java.util.UUID.randomUUID().toString()
    private var attempt=0
    private var roomId=""
    var lookup:(String)->String?={null}
    private val queue=java.util.concurrent.ConcurrentSkipListMap<Long,SoundSyncCodec.DecodedPacket>()
    private var opus:com.soundsync.app.audio.OpusStream?=null
    private var lost=0L
    private fun now()=System.currentTimeMillis()
    private fun send(msg:JSONObject){runCatching { ws?.send(session!!.seal(msg.toString().toByteArray()).toByteString()) }}
    fun target()=(state.targetBufferMs+state.syncOffsetMs+calibration+(if(adaptive)extra.toInt() else 0)).coerceIn(5,800)
    @Synchronized fun connect(rawUrl:String,pin:String="",deviceName:String="Android",retry:Boolean=false) {
        disconnect()
        if(!retry){attempt=0;roomId=""}
        val parsed=runCatching { SoundSyncCodec.normalizeTargetUrl(rawUrl) }.getOrNull()
        if(parsed==null||pin.trim().length<8){disconnectWithError("Enter a valid address and room PIN");return}
        val request=runCatching {Request.Builder().url(parsed.wsUrl).build()}.getOrNull()
        if(request==null){disconnectWithError("Invalid room URL");return}
        val gen=++connectionGen
        val secure=SecureSession()
        session=secure;hostIp=parsed.host;isInternetTunnel=parsed.isInternet
        stunTx=null
        val allowDirect=direct&&parsed.isInternet
        pktCounter=0;lost=0;clock=null;calibration=0;extra=0.0;gotUdpAudio=false
        deadline=now()+13000
        updateState{it.copy(connecting=true,targetUrl=parsed.wsUrl,transport="Connecting",errorMessage=null)}
        val port=try{
            val sock=DatagramSocket()
            udpSocket=sock;startUdpReceiver(sock);sock.localPort
        }catch(_:Exception){0}
        fun fail(message:String,terminal:Boolean=false){
            synchronized(this@SoundSyncClientEngine){
                if(gen!=connectionGen)return
                disconnect()
                if(terminal){updateState{it.copy(errorMessage=message)};return}
                val ticket=connectionGen
                updateState{it.copy(connecting=true,targetUrl=parsed.wsUrl,errorMessage="$message · Reconnecting…")}
                scheduler.schedule({
                    synchronized(this@SoundSyncClientEngine){
                        if(ticket==connectionGen)connect(if(parsed.isInternet)rawUrl else lookup(roomId)?:rawUrl,pin,deviceName,true)
                    }
                }, minOf(12000L,750L shl minOf(4,attempt++)),TimeUnit.MILLISECONDS)
            }
        }
        fun ping()=send(JSONObject().put("type","PING").put("t0",now()).put("lastRttMs",state.rttMs))
        pingFuture=scheduler.scheduleAtFixedRate({
            if(gen!=connectionGen)return@scheduleAtFixedRate
            if(!state.connected){
                if(now()>deadline)fail("Connection timed out")
                return@scheduleAtFixedRate
            }
            ping()
            if(now()-pong>9500||!state.hostMuted&&now()-lastAudio>9000){fail("Stream interrupted");return@scheduleAtFixedRate}
            if(!state.hostMuted&&now()-lastAudio>1450&&state.transport.contains("UDP")){
                send(JSONObject().put("type","PREFER_TRANSPORT").put("transport","ws"))
                gotUdpAudio=false;isInternetTunnel=parsed.isInternet
                updateState{it.copy(transport=if(parsed.isInternet)"Internet WS" else "LAN WS")}
            }
        },1200,1200,TimeUnit.MILLISECONDS)
        ws=httpClient.newWebSocket(request,object:WebSocketListener(){
            override fun onMessage(webSocket:WebSocket,text:String){
                if(gen!=connectionGen)return
                try{
                    val m=JSONObject(text)
                    require(m.getString("type")=="CHALLENGE")
                    secure.pair(m.getString("pub"),pin)
                    webSocket.send(JSONObject().put("pub",secure.pub).toString())
                    val hello=JSONObject().put("type","HELLO").put("identity",identity).put("name",deviceName)
                        .put("platform","android").put("udpPort",if(parsed.isInternet)0 else port).put("preferTransport",if(parsed.isInternet)"ws" else "udp")
                    webSocket.send(secure.seal(hello.toString().toByteArray()).toByteString())
                }catch(_:Exception){fail("Check host and app version",true)}
            }
            override fun onMessage(webSocket:WebSocket,bytes:ByteString){
                if(gen!=connectionGen)return
                try{
                    val plain=secure.open(bytes.toByteArray())
                    if(plain[0].toInt()!=123){handleAudioBytes(plain,plain.size,false);return}
                    val m=JSONObject(String(plain,Charsets.UTF_8))
                    when(m.getString("type")){
                        "WAIT"->{deadline=now()+60000;updateState{it.copy(errorMessage="Waiting for host approval")}}
                        "WELCOME"->{
                            if(state.connected)return
                            attempt=0;roomId=m.optString("roomId");clientId=m.getString("clientId")
                            hostUdpPort=m.optInt("udpAudioPort",48101);hostGain=m.optDouble("gain",1.0).toFloat()
                            val udp=m.optString("transport")=="udp"
                            pong=now();lastAudio=pong
                            updateState{it.copy(connected=true,connecting=false,errorMessage=null,roomName=m.optString("roomName"),transport=if(parsed.isInternet)"Internet WS" else if(udp)"LAN UDP" else "LAN WS")}
                            startPlaybackThread();ping()
                            if(udp)sendUdpRegister(hostIp,hostUdpPort,false)
                            if(allowDirect&&m.optBoolean("direct",false))Thread{
                                val socket=udpSocket?:return@Thread
                                val ips=m.optJSONArray("lanIps")
                                val nets=NetworkHelpers.getLocalIpv4List()
                                for(i in 0 until (ips?.length()?:0)){
                                    val ip=ips!!.optString(i)
                                    if(android.util.Patterns.IP_ADDRESS.matcher(ip).matches()&&nets.any{it.ip.substringBeforeLast('.')==ip.substringBeforeLast('.')}&&gen==connectionGen)sendUdpRegister(ip,hostUdpPort,true)
                                }
                                Thread.sleep(500)
                                if(gen==connectionGen&&!gotUdpAudio){
                                    val tx=ByteArray(12).also{java.security.SecureRandom().nextBytes(it)}
                                    stunTx=tx
                                    StunHelper.sendBindingRequests(socket,tx)
                                }
                            }.start()
                        }
                        "P2P_UDP_ANSWER"->if(allowDirect&&m.optInt("publicPort") in 1024..65535)sendUdpRegister(m.getString("publicIp"),m.getInt("publicPort"),true)
                        "PONG"->{
                            pong=now();val r=(pong-m.getLong("t0")).toInt().coerceAtLeast(0)
                            val sample=m.getLong("t1")+r/2-pong
                            val old=clock
                            if(old==null||kotlin.math.abs(sample-old)>1000)clock=sample else if(r<=state.rttMs*1.4+3)clock=old+((sample-old)*0.15).roundToInt()
                            updateState{it.copy(rttMs=if(it.rttMs==0)r else (it.rttMs*3+r)/4,packetsLost=lost,packetsReceived=pktCounter)}
                        }
                        "CALIBRATE"->calibration=m.optInt("ms")
                        "SET_GAIN"->{hostGain=m.optDouble("gain",1.0).toFloat();lastAudio=now();queue.clear();expectedSeq=null;updateState{it.copy(hostMuted=m.optBoolean("muted"))}}
                        "FORMAT"->{queue.clear();expectedSeq=null}
                        "KICKED"->fail("Disconnected by host",true)
                    }
                }catch(e:Exception){fail(e.message?:"Could not verify stream",true)}
            }
            override fun onClosing(webSocket:WebSocket,code:Int,reason:String){
                webSocket.close(1000,null);fail(if(code==4001)"PIN rejected or retry limit reached" else "Host stopped",code==4001)
            }
            override fun onFailure(webSocket:WebSocket,t:Throwable,response:Response?){fail(t.message?:"Connection lost")}
        })
    }
    private fun sendUdpRegister(targetIp: String, targetPort: Int, isP2p: Boolean) {
        val sock = udpSocket ?: return
        Thread {
            try {
                val reg=JSONObject().put("type","UDP_REGISTER").put("clientId",clientId).put("p2p",isP2p)
                val proof=android.util.Base64.encodeToString(session!!.seal(reg.toString().toByteArray()),2)
                val payload=JSONObject().put("clientId",clientId).put("proof",proof).toString().toByteArray()
                val addr = InetAddress.getByName(targetIp)
                repeat(if (isP2p) 6 else 3) {
                    sock.send(DatagramPacket(payload, payload.size, addr, targetPort))
                    Thread.sleep(55)
                }
            } catch (_: Exception) {}
        }.start()
    }

    private fun startUdpReceiver(sock: DatagramSocket) {
        udpRecvThread = Thread({
            val buf = ByteArray(4096)
            val pkt = DatagramPacket(buf, buf.size)
            while (!sock.isClosed && (state.connected || state.connecting)) {
                try {
                    pkt.length=buf.size;sock.receive(pkt)
                    if (StunHelper.isStunResponse(pkt.data, pkt.length)) {
                        val tx=stunTx?:continue
                        if(sock!==udpSocket||!pkt.data.copyOfRange(8,20).contentEquals(tx))continue
                        val mapped = StunHelper.parseBindingResponse(pkt.data, pkt.length)
                        if (mapped != null && isInternetTunnel) {
                            stunTx=null
                            send(JSONObject().apply {
                                put("type", "P2P_UDP_OFFER")
                                put("publicIp", mapped.ip)
                                put("publicPort", mapped.port)
                            })
                        }
                        continue
                    }
                    if (pkt.length > 0 && pkt.data[0].toInt() == '{'.code) continue
                    val plain=session!!.open(pkt.data.copyOf(pkt.length))
                    if(udpSocket===sock)handleAudioBytes(plain,plain.size,true)
                } catch (_: Exception) {
                    if (sock.isClosed) break
                }
            }
        }, "SoundSync-UdpRecv").apply { start() }
    }

    private fun handleAudioBytes(data: ByteArray, length: Int, fromUdp: Boolean) {
        if (!state.connected) return
        if(length<16||data[0].toInt()!=83)return
        if(data[3].toInt()==3&&opus==null)opus=com.soundsync.app.audio.OpusStream(false)
        val p=SoundSyncCodec.parseAudioPacket(data,length,opus)?:return
        if(fromUdp&&!gotUdpAudio){
            gotUdpAudio=true
            updateState{it.copy(transport=if(isInternetTunnel)"P2P UDP" else "LAN UDP")}
        }
        val time=now()
        if(adaptive&&pktCounter>0)extra=(extra*.975+minOf(100L,kotlin.math.abs(time-lastAudio-p.pcm48Stereo.size/96))*.05).coerceIn(0.0,130.0)
        lastAudio=time;pktCounter++
        val label=when(p.codec){1->"PCM";3->"Opus";else->"ADPCM"}+" "+(p.sampleRate/1000)+" kHz"
        if(state.codecLabel!=label)updateState{it.copy(codecLabel=label)}
        if(expectedSeq!=null&&kotlin.math.abs((expectedSeq?:0L)-p.seq)>200){queue.clear();expectedSeq=null}
        if(p.seq<(expectedSeq?:0L))return
        queue[p.seq]=p
        while(queue.size>185)queue.pollFirstEntry()
    }

    private fun startPlaybackThread() {
        stopPlaybackThread()
        val sampleRate = 48000
        val minBuf = AudioTrack.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_OUT_STEREO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        val bufBytes = max(minBuf, 480 * 2 * 4)

        val builder = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(sampleRate)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                    .build()
            )
            .setBufferSizeInBytes(bufBytes)
            .setTransferMode(AudioTrack.MODE_STREAM)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
        }

        val track = builder.build()
        // Shrink active AudioTrack buffer size to 10ms (480 frames) on API 24+ so hardware delay stays ~10-15ms
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                val cap = track.bufferCapacityInFrames
                val desired = max(240, min(cap, 480))
                track.bufferSizeInFrames = desired
            } catch (_: Exception) {}
        }
        audioTrack = track

        playThread = Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            var trackPlaying=false
            var check=now()
            var under=track.underrunCount
            var quiet=0
            var last:ShortArray?=null
            try{
                while(state.connected&&audioTrack===track){
                    val first=queue.firstEntry()
                    val offset=clock
                    if(first==null||offset==null){Thread.sleep(2);continue}
                    val seq=first.key
                    val want=expectedSeq?:seq
                    if(seq<want){queue.remove(seq);continue}
                    val late=now()+offset-first.value.timestampMs-target()
                    if(late<0){Thread.sleep(minOf(4L,-late));continue}
                    val p=queue.remove(seq)?:continue
                    expectedSeq=seq+1
                    if(seq>want){
                        lost+=seq-want
                        last?.let{ old->
                            val fade=ShortArray(480){i->(old[old.size-480+i]*(480-i)/480).toShort()}
                            track.write(fade,0,480,AudioTrack.WRITE_NON_BLOCKING)
                        }
                    }
                    if(late>maxOf(32,state.rttMs*8/10)&&queue.size>1)continue
                    val pcm=p.pcm48Stereo
                    val gain=if(state.muted||state.hostMuted)0f else state.volume*hostGain
                    if(gain!=1f)for(i in pcm.indices)pcm[i]=(pcm[i]*gain).toInt().coerceIn(-32768,32767).toShort()
                    if(pcm.size>=480)last=pcm
                    if(now()-lastMeterEmitMs>=40){lastMeterEmitMs=now();onSpectrum(SoundSyncCodec.computeSpectrumBars(pcm,2))}
                    if(now()-check>=1000){
                        check=now()
                        val cur=track.underrunCount
                        if(cur>under){quiet=0;track.bufferSizeInFrames=min(track.bufferCapacityInFrames,track.bufferSizeInFrames+240)}
                        else if(++quiet>=10){quiet=0;track.bufferSizeInFrames=max(480,track.bufferSizeInFrames-240)}
                        under=cur
                    }
                    if(!trackPlaying){track.play();trackPlaying=true}
                    if(track.write(pcm,0,pcm.size,AudioTrack.WRITE_BLOCKING)<0)error("Audio output unavailable")
                }
            }catch(_:InterruptedException){}catch(e:Exception){if(track===audioTrack)scheduler.execute {if(track===audioTrack)disconnectWithError(e.message?:"Output failed")}}
        }, "SoundSync-AudioPlay").apply { start() }
    }

    private fun stopPlaybackThread() {
        val t = playThread
        playThread = null
        t?.interrupt();try { t?.join(300) } catch (_: Exception) {}
        try {
            audioTrack?.pause()
            audioTrack?.flush()
            audioTrack?.release()
        } catch (_: Exception) {}
        audioTrack = null
    }

    @SuppressLint("MissingPermission")
    fun startMicSend() {
        if (!state.connected || state.micSending) return
        updateState { it.copy(micSending = true) }
        send(JSONObject().apply {
            put("type", "MIC_STATUS")
            put("active", true)
        })

        micThread = Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
            val rate = 48000
            val minBuf = AudioRecord.getMinBufferSize(
                rate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )
            val rec = AudioRecord(
                if(voiceProcessing) MediaRecorder.AudioSource.VOICE_COMMUNICATION else MediaRecorder.AudioSource.MIC,
                rate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                max(minBuf, 960 * 4)
            )
            if (rec.state != AudioRecord.STATE_INITIALIZED) {
                rec.release()
                error("Could not initialize microphone")
            }

            val frame = ShortArray(960) // 20ms @ 48kHz mono
            val adpcmStates = arrayOf(SoundSyncCodec.AdpcmState())
            var seq = 0L
            val startMs = System.currentTimeMillis()
            val fx=if(voiceProcessing)runCatching {android.media.audiofx.AcousticEchoCanceler.create(rec.audioSessionId)?.apply{enabled=true}}.getOrNull() else null
            val ns=if(voiceProcessing)runCatching {android.media.audiofx.NoiseSuppressor.create(rec.audioSessionId)?.apply{enabled=true}}.getOrNull() else null
            try {
                rec.startRecording()
                while (state.connected && state.micSending) {
                    var readTotal = 0
                    while (readTotal < frame.size && state.connected && state.micSending) {
                        val r = rec.read(frame, readTotal, frame.size - readTotal)
                        if (r <= 0) error("Microphone interrupted")
                        readTotal += r
                    }
                    if (readTotal == frame.size) {
                        val payload = SoundSyncCodec.encodeImaAdpcm(frame, 1, adpcmStates)
                        val pkt = SoundSyncCodec.buildAudioPacket(
                            codec = SoundSyncCodec.CODEC_ADPCM,
                            channels = 1,
                            sampleRate = 48000,
                            frameCount = 960,
                            seq = seq++,
                            timestampMs = System.currentTimeMillis() - startMs,
                            flags = SoundSyncCodec.FLAG_CLIENT_AUDIO,
                            payload = payload
                        )
                        if((ws?.queueSize()?:0)<32768)session?.seal(pkt)?.let{ws?.send(it.toByteString())}
                    }
                }
            } finally {
                runCatching{fx?.release()};runCatching{ns?.release()}
                runCatching{rec.stop()};runCatching{rec.release()}
            }
        }, "SoundSync-ClientMic").apply {
            uncaughtExceptionHandler=Thread.UncaughtExceptionHandler { thread,_ ->
                if(thread===micThread && this@SoundSyncClientEngine.state.micSending){
                    updateState { it.copy(micSending=false,errorMessage="Microphone unavailable. Check access and try again.") }
                    runCatching { send(JSONObject().put("type","MIC_STATUS").put("active",false)) }
                }
            }
        }
        micThread?.start()
    }

    fun stopMicSend() {
        val was = state.micSending
        updateState { it.copy(micSending = false) }
        try { micThread?.join(250) } catch (_: Exception) {}
        micThread = null
        if (was && state.connected) {
            send(JSONObject().apply {
                put("type", "MIC_STATUS")
                put("active", false)
            })
        }
    }

    fun setOptions(
        volume: Float? = null,
        muted: Boolean? = null,
        targetBufferMs: Int? = null,
        syncOffsetMs: Int? = null
    ) {
        updateState { cur ->
            cur.copy(
                volume = volume?.coerceIn(0f, 1.5f) ?: cur.volume,
                muted = muted ?: cur.muted,
                targetBufferMs = targetBufferMs?.coerceIn(5, 200) ?: cur.targetBufferMs,
                syncOffsetMs = syncOffsetMs?.coerceIn(-300, 300) ?: cur.syncOffsetMs
            )
        }
    }

    private fun disconnectWithError(msg: String) {
        disconnect()
        updateState { it.copy(errorMessage = msg) }
    }

    @Synchronized fun disconnect() {
        ++connectionGen
        stopMicSend()
        val prevVol = state.volume
        val prevBuf = state.targetBufferMs
        val prevSync = state.syncOffsetMs
        updateState {
            ClientState(
                volume = prevVol,
                targetBufferMs = prevBuf,
                syncOffsetMs = prevSync
            )
        }
        pingFuture?.cancel(false)
        pingFuture = null
        udpWatchdogFuture?.cancel(false)
        udpWatchdogFuture = null
        try { ws?.close(1000, "Client closed") } catch (_: Exception) {}
        ws = null
        try { udpSocket?.close() } catch (_: Exception) {}
        udpSocket = null
        stopPlaybackThread()
        queue.clear();session=null;runCatching {opus?.close()};opus=null
        bufferedSamples = 0
        expectedSeq = null
        onSpectrum(List(24) { 0.04f })
    }
}
