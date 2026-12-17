package com.soundsync.app

import android.Manifest
import android.app.Activity
import android.content.*
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.media.projection.MediaProjectionManager
import android.os.*
import android.webkit.*
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.soundsync.app.service.SoundSyncBus
import com.soundsync.app.service.SoundSyncService
import org.json.*
import java.io.ByteArrayInputStream

class MainActivity:ComponentActivity(){
    private lateinit var page:WebView
    private val bus=SoundSyncBus
    private val handler=Handler(Looper.getMainLooper())
    private var ready=false
    private var background=true
    private var pending:JSONObject?=null
    private var last=""
    private var lastError=""
    private val qr=registerForActivityResult(ScanContract()){ r->r.contents?.let{ deliver(JSONObject().put("scan",it.take(500))) } }
    private val projection=registerForActivityResult(ActivityResultContracts.StartActivityForResult()){ r->
        val opts=pending
        pending=null
        if(opts!=null&&r.resultCode==Activity.RESULT_OK&&r.data!=null)host(opts,r.resultCode,r.data)
        else errorText("Internal audio permission declined")
    }
    private val permission=registerForActivityResult(ActivityResultContracts.RequestPermission()){granted->
        val o=pending
        pending=null
        if(o!=null&&granted)handle(o) else errorText("Permission declined")
    }
    private val notification=registerForActivityResult(ActivityResultContracts.RequestPermission()){}
    private fun deliver(data:JSONObject){
        if(!isDestroyed)page.evaluateJavascript("window.irisUpdate && window.irisUpdate("+data.toString()+")",null)
    }
    private fun errorText(reason:String)=deliver(JSONObject().put("error",reason))
    private fun need(o:JSONObject,p:String):Boolean{
        if(checkSelfPermission(p)==PackageManager.PERMISSION_GRANTED)return false
        pending=o;permission.launch(p);return true
    }
    private fun host(o:JSONObject,code:Int,data:Intent?){
        startHostAction(this,o.getString("roomName"),o.getString("roomPin"),o.getString("sourceMode"),o.getString("qualityId"),code,data)
    }
    private fun service(action:String)=startService(Intent(this,SoundSyncService::class.java).setAction(action))
    private fun handle(o:JSONObject){
        val s=bus.serviceRef
        if(s==null){
            SoundSyncService.ensureDiscoveryRunning(this)
            handler.postDelayed({if(!isDestroyed&&bus.serviceRef!=null)handle(o)},250)
            return
        }
        val h=s.hostEngine
        val c=s.clientEngine
        val action=o.getString("action")
        if(o.has("approval"))h.approval=o.getBoolean("approval")
        if(o.has("adaptive"))c.adaptive=o.getBoolean("adaptive")
        if(o.has("direct"))c.direct=o.getBoolean("direct")
        if(o.has("identity"))c.identity=o.getString("identity")
        if(o.has("voiceProcessing"))c.voiceProcessing=o.getBoolean("voiceProcessing")
        if(o.has("background"))background=o.getBoolean("background")
        if(o.has("systemGain")&&o.optString("sourceMode",h.getState().sourceMode)!="mic")h.gain=o.getDouble("systemGain").toFloat()
        if(o.has("micGain")&&o.optString("sourceMode",h.getState().sourceMode)=="mic")h.gain=o.getDouble("micGain").toFloat()
        if(action=="client"||action=="join"||action=="ready"){
            c.setOptions(if(o.has("volume"))o.getDouble("volume").toFloat() else null,if(o.has("muted"))o.getBoolean("muted") else null,
                if(o.has("targetBufferMs"))o.getInt("targetBufferMs") else null,if(o.has("syncOffsetMs"))o.getInt("syncOffsetMs") else null)
        }
        when(action){
            "ready"->{ready=true;last="";if(Build.VERSION.SDK_INT>=33&&checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED)notification.launch(Manifest.permission.POST_NOTIFICATIONS)}
            "start"->{
                if(need(o,Manifest.permission.RECORD_AUDIO))return
                if(o.getString("sourceMode")=="internal"){
                    if(Build.VERSION.SDK_INT<29){errorText("Internal audio requires Android 10 or later");return}
                    pending=o
                    projection.launch(getSystemService(MediaProjectionManager::class.java).createScreenCaptureIntent())
                }else host(o,0,null)
            }
            "host"->{
                if(o.has("roomPin")){
                    val p=o.getString("roomPin").trim()
                    require(p.length>=8&&(h.anywhere.status=="idle"||p.length>=12)){"Use at least 12 characters for Anywhere"}
                    h.pinText=p
                }
                if(o.has("qualityId"))h.setPreset(o.getString("qualityId"))
                if(o.has("masterMute"))h.masterMute=o.getBoolean("masterMute")
            }
            "tunnel"->h.startAnywhere(o.optString("route")=="lhr")
            "tunnelStop"->h.anywhere.stop()
            "join"->startClientAction(this,o.getString("url"),o.getString("pin"),o.getString("deviceName"))
            "disconnect"->service(SoundSyncService.ACTION_STOP_CLIENT)
            "stop"->service(SoundSyncService.ACTION_STOP_HOST)
            "mic"->if(!need(o,Manifest.permission.RECORD_AUDIO))service(SoundSyncService.ACTION_TOGGLE_MIC)
            "rescan"->SoundSyncService.ensureDiscoveryRunning(this)
            "scan"->if(!need(o,Manifest.permission.CAMERA))qr.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setBeepEnabled(false))
            "copy"->getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Room",o.getString("text")))
            "qr"->{
                val out=java.io.ByteArrayOutputStream()
                generateQrBitmap(o.getString("text"))?.compress(Bitmap.CompressFormat.PNG,100,out)
                deliver(JSONObject().put("qrFor",o.getString("text")).put("qr","data:image/png;base64,"+android.util.Base64.encodeToString(out.toByteArray(),2)))
            }
            "manage"->{
                val id=o.optString("id")
                when(val op=o.optString("op")){
                    "mute"->h.toggleClientMute(id)
                    "kick"->h.kickClient(id)
                    else->h.manage(id,op,o.optDouble("value",0.0).toFloat())
                }
            }
        }
    }

    private fun snapshot(){
        val s=bus.serviceRef?:return
        val h=bus.hostState.value
        val c=bus.clientState.value
        val clients=JSONArray()
        h.clients.forEach { clients.put(JSONObject().put("id",it.id).put("name",it.name).put("platform",it.platform).put("pending",it.pending)
            .put("muted",it.muted).put("micActive",it.micActive).put("delay",it.delay).put("volume",it.gain.toDouble()).put("transport",it.transport).put("rttMs",it.rtt)) }
        val hosts=JSONArray()
        bus.discoveredHosts.value.forEach{hosts.put(JSONObject().put("roomName",it.roomName).put("ip",it.ip).put("wsPort",it.wsPort))}
        val obj=JSONObject().put("host",JSONObject().put("running",h.running).put("masterMute",s.hostEngine.masterMute)
            .put("roomName",h.roomName).put("primaryIp",h.localIp).put("webPort",h.webPort).put("roomPin",if(h.running)s.hostEngine.pinText else "")
            .put("clients",clients).put("errorMessage",h.errorMessage))
            .put("client",JSONObject().put("connecting",c.connecting).put("connected",c.connected).put("roomName",c.roomName)
            .put("rttMs",c.rttMs).put("codecLabel",c.codecLabel).put("transport",c.transport).put("errorMessage",c.errorMessage)
            .put("micSending",c.micSending).put("muted",c.muted).put("packetsLost",c.packetsLost).put("packetsReceived",c.packetsReceived)
            .put("effectiveMs",s.clientEngine.target())).put("hosts",hosts)
        val tunnel=s.hostEngine.anywhere
        obj.put("tunnel",JSONObject().put("status",tunnel.status).put("verified",tunnel.verified).put("publicUrl",tunnel.url))
        val err=h.errorMessage?:c.errorMessage?:tunnel.message
        if(err!=lastError&&err.isNotBlank())errorText(err)
        lastError=err
        if(last!=obj.toString()){last=obj.toString();deliver(obj)}
    }
    private var next=0L
    private val tick=object:Runnable{
        override fun run(){
            if(ready){
                if(SystemClock.uptimeMillis()>=next){snapshot();next=SystemClock.uptimeMillis()+350}
                if(bus.hostState.value.running||bus.clientState.value.connected)
                    deliver(JSONObject().put("meter",JSONObject().put("peak",(bus.spectrum.value.maxOrNull()?:0f).toDouble())))
            }
            handler.postDelayed(this,if(bus.hostState.value.running||bus.clientState.value.connected)55L else 350L)
        }
    }
    override fun onResume(){super.onResume();page.onResume();handler.post(tick)}
    override fun onPause(){handler.removeCallbacks(tick);page.onPause();super.onPause()}
    override fun onStop(){
        if(!background&&!isChangingConfigurations&&pending==null){
            if(bus.hostState.value.running)service(SoundSyncService.ACTION_STOP_HOST)
            if(bus.clientState.value.connected||bus.clientState.value.connecting)service(SoundSyncService.ACTION_STOP_CLIENT)
        }
        super.onStop()
    }
    override fun onDestroy(){handler.removeCallbacksAndMessages(null);page.removeJavascriptInterface("IrisBridge");page.destroy();super.onDestroy()}
    @android.annotation.SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState:Bundle?){
        super.onCreate(savedInstanceState)
        SoundSyncService.ensureDiscoveryRunning(this)
        page=WebView(this)
        page.settings.apply{javaScriptEnabled=true;domStorageEnabled=true;allowFileAccess=false;allowContentAccess=false}
        page.webViewClient=object:WebViewClient(){
            override fun shouldOverrideUrlLoading(view:WebView?,request:WebResourceRequest?)=true
            override fun shouldInterceptRequest(view:WebView,request:WebResourceRequest):WebResourceResponse{
                val path=request.url.path?.removePrefix("/")?:""
                if(request.url.scheme=="https"&&request.url.authority=="iris.invalid"&&path in setOf("index.html","app.js","lucide.min.js","styles.css")){
                    val type=when{path.endsWith(".js")->"application/javascript";path.endsWith(".css")->"text/css";else->"text/html"}
                    return WebResourceResponse(type,"UTF-8",assets.open(path))
                }
                return WebResourceResponse("text/plain","UTF-8",ByteArrayInputStream(ByteArray(0)))
            }
        }
        page.addJavascriptInterface(object{
            @JavascriptInterface fun post(message:String){handler.post{runCatching{handle(JSONObject(message))}.onFailure{errorText(it.message?:"Action failed")}}}
        },"IrisBridge")
        setContentView(page)
        page.loadUrl("https://iris.invalid/index.html")
    }
}
private fun startClientAction(ctx: Context, url: String, pin: String, deviceName: String) {
    val i = Intent(ctx, SoundSyncService::class.java).apply {
        action = SoundSyncService.ACTION_START_CLIENT
        putExtra(SoundSyncService.EXTRA_URL, url)
        putExtra(SoundSyncService.EXTRA_PIN, pin)
        putExtra(SoundSyncService.EXTRA_DEVICE_NAME, deviceName)
    }
    ContextCompat.startForegroundService(ctx, i)
}

private fun startHostAction(
    ctx: Context,
    roomName: String,
    pin: String,
    sourceMode: String,
    presetId: String,
    projCode: Int,
    projData: Intent?
) {
    val i = Intent(ctx, SoundSyncService::class.java).apply {
        action = SoundSyncService.ACTION_START_HOST
        putExtra(SoundSyncService.EXTRA_ROOM_NAME, roomName)
        putExtra(SoundSyncService.EXTRA_PIN, pin)
        putExtra(SoundSyncService.EXTRA_SOURCE_MODE, sourceMode)
        putExtra(SoundSyncService.EXTRA_PRESET_ID, presetId)
        putExtra(SoundSyncService.EXTRA_PROJ_CODE, projCode)
        if (projData != null) putExtra(SoundSyncService.EXTRA_PROJ_DATA, projData)
    }
    ContextCompat.startForegroundService(ctx, i)
}

private fun generateQrBitmap(content: String): Bitmap? {
    return try {
        val size = 320
        val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size)
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.RGB_565)
        for (x in 0 until size) {
            for (y in 0 until size) {
                bmp.setPixel(x, y, if (matrix[x, y]) android.graphics.Color.BLACK else android.graphics.Color.WHITE)
            }
        }
        bmp
    } catch (_: Exception) {
        null
    }
}
