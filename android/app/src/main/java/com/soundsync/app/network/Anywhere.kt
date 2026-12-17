package com.soundsync.app.network

import com.jcraft.jsch.*
import java.io.File
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicInteger
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

// Optional, outbound only. Never use device accounts, user keys or passwords.
class Anywhere {
    var files: File?=null
    @Volatile var url=""
    @Volatile var status="idle"
    @Volatile var message=""
    @Volatile var verified=false
    private val generation=AtomicInteger()
    @Volatile private var ssh:Session?=null
    @Synchronized fun stop(){
        generation.incrementAndGet()
        val old=ssh
        ssh=null;url="";verified=false;status="idle";message=""
        if(old!=null)Thread{runCatching{old.disconnect()}}.start()
    }
    private fun verify(link:String,roomId:String):Boolean=runCatching {
        val connection=URL("$link/health").openConnection() as HttpsURLConnection
        try{
            connection.connectTimeout=4000
            connection.readTimeout=4000
            connection.instanceFollowRedirects=false
            connection.useCaches=false
            require(connection.responseCode==200&&connection.contentType?.startsWith("application/json")==true)
            val data=connection.inputStream.bufferedReader().use{reader->
                val text=StringBuilder()
                while(text.length<2048){
                    val c=reader.read()
                    if(c<0)break
                    text.append(c.toChar())
                }
                JSONObject(text.toString())
            }
            data.optString("app")=="SoundSync"&&data.optBoolean("ok")&&data.optString("roomId")==roomId
        }finally{connection.disconnect()}
    }.getOrDefault(false)

    @Synchronized fun start(roomId:String,alternate:Boolean){
        stop()
        val server=if(alternate)"localhost.run" else "serveo.net"
        val user=if(alternate)"nokey" else "soundsync"
        val pattern=if(alternate)Regex("https://[a-zA-Z0-9-]+[.]lhr[.]life(?=[\\s/]|$)") else Regex("https://[a-zA-Z0-9.-]+[.](serveo[.]net|serveousercontent[.]com)(?=[\\s/]|$)")
        val ticket=generation.get()
        status="starting"
        Thread({
            var retries=0
            while(generation.get()==ticket){
                var session:Session?=null
                try {
                    val known=File(requireNotNull(files),if(alternate)"iris_lhr_known_hosts" else "iris_known_hosts")
                    val j=JSch()
                    if(known.exists())j.setKnownHosts(known.path)
                    val s=j.getSession(user,server,22)
                    session=s
                    synchronized(this){if(ticket!=generation.get())return@Thread;ssh=s}
                    s.setConfig("StrictHostKeyChecking",if(known.exists())"yes" else "ask")
                    if(!known.exists())s.userInfo=object:UserInfo{
                        override fun getPassphrase():String?=null
                        override fun getPassword():String?=null
                        override fun promptPassword(message:String?)=false
                        override fun promptPassphrase(message:String?)=false
                        override fun promptYesNo(message:String?)=!known.exists()&&ticket==generation.get()
                        override fun showMessage(message:String?){}
                    }
                    s.setConfig("PreferredAuthentications","none")
                    s.setConfig("server_host_key","ecdsa-sha2-nistp256,rsa-sha2-512,rsa-sha2-256")
                    s.setServerAliveInterval(15000);s.setServerAliveCountMax(3)
                    s.connect(12000)
                    if(!known.exists())known.writeText(server+" "+s.hostKey.type+" "+s.hostKey.key+System.lineSeparator())
                    if(ticket!=generation.get())break
                    s.setPortForwardingR(80,"127.0.0.1",48103)
                    val ch=s.openChannel("shell") as ChannelShell
                    val output=object:ByteArrayOutputStream(){
                        override fun write(b:ByteArray,off:Int,len:Int){if(size()<8192)super.write(b,off,len)}
                    }
                    ch.setPty(false);ch.setOutputStream(output);ch.setExtOutputStream(output);ch.connect(8000)
                    val end=System.currentTimeMillis()+16000
                    var recheck=Long.MAX_VALUE
                    while(generation.get()==ticket&&s.isConnected){
                        if(url.isEmpty()){
                            val match=pattern.find(output.toString("UTF-8").replace(Regex("\u001b\\[[0-9;]*m"),""))
                            if(match!=null){
                                val ok=verify(match.value,roomId)
                                synchronized(this){
                                    if(ticket!=generation.get())return@Thread
                                    verified=ok;url=match.value;status="connected";message=""
                                }
                                if(!ok)recheck=System.currentTimeMillis()+15000
                            }
                            else if(System.currentTimeMillis()>end)error("Tunnel did not return a link")
                        }else if(System.currentTimeMillis()>=recheck){
                            recheck=Long.MAX_VALUE
                            val ok=verify(url,roomId)
                            synchronized(this){if(ticket==generation.get())verified=ok}
                        }
                        Thread.sleep(300)
                    }
                    if(ticket==generation.get())error("Tunnel closed")
                }catch(e:Throwable){
                    synchronized(this){
                        if(ticket!=generation.get())return@Thread
                        url="";verified=false
                        if(++retries>2||e.message?.contains("Auth fail",true)==true){
                            status="error";message="Anywhere could not connect. Choose another provider or share locally."
                            return@Thread
                        }
                        status="starting"
                    }
                    Thread.sleep(2500L*retries)
                }finally{runCatching{session?.disconnect()}}
            }
        },"SoundSync-Anywhere").start()
    }
}
