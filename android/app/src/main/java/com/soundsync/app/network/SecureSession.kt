package com.soundsync.app.network

import android.util.Base64
import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.KeyPairGenerator
import java.security.KeyFactory
import java.security.interfaces.ECPublicKey
import java.security.spec.*
import javax.crypto.*
import javax.crypto.spec.*

class SecureSession {
    private val local = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
    private fun coord(n: BigInteger) = (ByteArray(32) + n.toByteArray()).takeLast(32).toByteArray()
    val pub = (local.public as ECPublicKey).w.let { Base64.encodeToString(byteArrayOf(4)+coord(it.affineX)+coord(it.affineY),Base64.NO_WRAP) }
    private lateinit var tx: SecretKeySpec
    private lateinit var rx: SecretKeySpec
    private var count=0L
    private var high=0L
    private val seen=HashSet<Long>()
    private fun mac(key:ByteArray, input:ByteArray)=Mac.getInstance("HmacSHA256").run {
        init(SecretKeySpec(key,"HmacSHA256")); doFinal(input)
    }
    @Synchronized fun pair(peer:String,pin:String,server:Boolean=false){
        require(!::tx.isInitialized && pin.isNotBlank() && peer.length==88)
        val bytes=Base64.decode(peer,Base64.NO_WRAP)
        require(bytes.size==65 && bytes[0].toInt()==4)
        val point=ECPoint(BigInteger(1,bytes.copyOfRange(1,33)),BigInteger(1,bytes.copyOfRange(33,65)))
        val spec=ECPublicKeySpec(point,(local.public as ECPublicKey).params)
        val secret=KeyAgreement.getInstance("ECDH").run {
            init(local.private); doPhase(KeyFactory.getInstance("EC").generatePublic(spec),true); generateSecret()
        }
        val transcript=if(server) "Iris/2|$pub|$peer" else "Iris/2|$peer|$pub"
        val key=mac(pin.trim().toByteArray(),secret+transcript.toByteArray())
        tx=SecretKeySpec(mac(key,(if(server)"host" else "listener").toByteArray()),"AES")
        rx=SecretKeySpec(mac(key,(if(server)"listener" else "host").toByteArray()),"AES")
    }
    @Synchronized fun seal(data:ByteArray):ByteArray{
        require(++count<=0xffffffffL)
        val iv=ByteBuffer.allocate(12).putInt(8,count.toInt()).array()
        val c=Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE,tx,GCMParameterSpec(128,iv))
        return iv+c.doFinal(data)
    }
    @Synchronized fun open(data:ByteArray):ByteArray{
        require(data.size in 29..65536)
        val id=ByteBuffer.wrap(data).getInt(8).toLong() and 0xffffffffL
        require(id>0 && id>high-1024 && !seen.contains(id))
        val c=Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE,rx,GCMParameterSpec(128,data,0,12))
        val plain=c.doFinal(data,12,data.size-12)
        high=maxOf(high,id); seen.add(id)
        if(seen.size>1280)seen.removeAll { it<=high-1024 }
        return plain
    }
}
