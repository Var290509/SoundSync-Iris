package com.soundsync.app.network

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress


object StunHelper {
    data class MappedAddress(val ip: String, val port: Int)

    private val STUN_SERVERS = listOf(
        "stun.l.google.com" to 19302,
        "stun.cloudflare.com" to 3478
    )

    fun isStunResponse(buf: ByteArray, length: Int): Boolean {
        return length >= 20 && buf[0] == 0x01.toByte() && buf[1] == 0x01.toByte()
    }

    fun parseBindingResponse(buf: ByteArray, length: Int): MappedAddress? {
        if (!isStunResponse(buf, length)) return null
        var off = 20
        while (off + 4 <= length) {
            val type = ((buf[off].toInt() and 0xFF) shl 8) or (buf[off + 1].toInt() and 0xFF)
            val attrLen = ((buf[off + 2].toInt() and 0xFF) shl 8) or (buf[off + 3].toInt() and 0xFF)
            if (off + 4 + attrLen > length) break
            if (type == 0x0020 && attrLen >= 8 && buf[off + 5] == 0x01.toByte()) {
                val rawPort = ((buf[off + 6].toInt() and 0xFF) shl 8) or (buf[off + 7].toInt() and 0xFF)
                val port = rawPort xor 0x2112
                val ip = "${(buf[off + 8].toInt() and 0xFF) xor 0x21}." +
                    "${(buf[off + 9].toInt() and 0xFF) xor 0x12}." +
                    "${(buf[off + 10].toInt() and 0xFF) xor 0xA4}." +
                    "${(buf[off + 11].toInt() and 0xFF) xor 0x42}"
                return MappedAddress(ip, port)
            }
            if (type == 0x0001 && attrLen >= 8 && buf[off + 5] == 0x01.toByte()) {
                val port = ((buf[off + 6].toInt() and 0xFF) shl 8) or (buf[off + 7].toInt() and 0xFF)
                val ip = "${buf[off + 8].toInt() and 0xFF}." +
                    "${buf[off + 9].toInt() and 0xFF}." +
                    "${buf[off + 10].toInt() and 0xFF}." +
                    "${buf[off + 11].toInt() and 0xFF}"
                return MappedAddress(ip, port)
            }
            off += 4 + ((attrLen + 3) and 3.inv())
        }
        return null
    }

    fun sendBindingRequests(sock: DatagramSocket, tx:ByteArray) {
        val req = ByteArray(20)
        req[0] = 0x00; req[1] = 0x01 // Binding Request
        req[2] = 0x00; req[3] = 0x00
        req[4] = 0x21; req[5] = 0x12; req[6] = 0xA4.toByte(); req[7] = 0x42 // Magic Cookie
        require(tx.size==12)
        System.arraycopy(tx, 0, req, 8, 12)

        for ((host, port) in STUN_SERVERS) {
            try {
                val addr = InetAddress.getByName(host)
                sock.send(DatagramPacket(req, req.size, addr, port))
            } catch (_: Exception) {}
        }
    }
}
