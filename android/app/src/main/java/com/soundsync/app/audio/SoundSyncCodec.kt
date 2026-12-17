package com.soundsync.app.audio

import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt

object SoundSyncCodec {
    const val MAGIC_0: Byte = 0x53 // 'S'
    const val MAGIC_1: Byte = 0x53 // 'S'
    const val HEADER_SIZE = 16

    const val CODEC_PCM = 1
    const val CODEC_ADPCM = 2

    const val RATE_CODE_48000 = 1
    const val RATE_CODE_24000 = 2
    const val RATE_CODE_44100 = 3

    const val FLAG_CLIENT_AUDIO = 0x01
    const val FLAG_SILENCE = 0x02

    private val IMA_INDEX_TABLE = intArrayOf(
        -1, -1, -1, -1, 2, 4, 6, 8,
        -1, -1, -1, -1, 2, 4, 6, 8
    )

    private val IMA_STEP_TABLE = intArrayOf(
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
        19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
        50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
        130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
        337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
        876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
        2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
        5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
        15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
    )

    class AdpcmState(var predictor: Int = 0, var stepIndex: Int = 0)

    data class DecodedPacket(
        val flags: Int,
        val codec: Int,
        val channels: Int,
        val sampleRate: Int,
        val frameCount: Int,
        val seq: Long,
        val timestampMs: Long,
        val pcm48Stereo: ShortArray
    )

    fun rateToCode(rate: Int): Int = when (rate) {
        24000 -> RATE_CODE_24000
        44100 -> RATE_CODE_44100
        else -> RATE_CODE_48000
    }

    fun codeToRate(code: Int): Int = when (code) {
        RATE_CODE_24000 -> 24000
        RATE_CODE_44100 -> 44100
        else -> 48000
    }

    private fun clamp16(v: Int): Int = when {
        v > 32767 -> 32767
        v < -32768 -> -32768
        else -> v
    }

    private fun clampIdx(idx: Int): Int = when {
        idx < 0 -> 0
        idx > 88 -> 88
        else -> idx
    }

    fun convertPcmFormat(
        src: ShortArray,
        srcChannels: Int,
        srcRate: Int,
        dstChannels: Int,
        dstRate: Int
    ): ShortArray {
        if (srcChannels == dstChannels && srcRate == dstRate) return src
        val srcFrames = src.size / srcChannels
        val stepRate = if (srcRate == 48000 && dstRate == 24000) 2 else 1
        val dstFrames = srcFrames / stepRate
        val out = ShortArray(dstFrames * dstChannels)

        for (i in 0 until dstFrames) {
            val si = i * stepRate
            val l: Int
            val r: Int
            if (stepRate == 2) {
                if (srcChannels == 2) {
                    l = (src[si * 2].toInt() + src[(si + 1) * 2].toInt()) shr 1
                    r = (src[si * 2 + 1].toInt() + src[(si + 1) * 2 + 1].toInt()) shr 1
                } else {
                    l = (src[si].toInt() + src[si + 1].toInt()) shr 1
                    r = l
                }
            } else {
                if (srcChannels == 2) {
                    l = src[si * 2].toInt()
                    r = src[si * 2 + 1].toInt()
                } else {
                    l = src[si].toInt()
                    r = l
                }
            }
            if (dstChannels == 1) {
                out[i] = ((l + r) shr 1).toShort()
            } else {
                out[i * 2] = l.toShort()
                out[i * 2 + 1] = r.toShort()
            }
        }
        return out
    }

    fun encodeImaAdpcm(pcm: ShortArray, channels: Int, states: Array<AdpcmState>): ByteArray {
        val frames = pcm.size / channels
        val nibBytesPerCh = (frames + 1) / 2
        val blockSizePerCh = 4 + nibBytesPerCh
        val out = ByteArray(blockSizePerCh * channels)

        for (ch in 0 until channels) {
            val st = states[ch]
            val base = ch * blockSizePerCh
            out[base] = (st.predictor and 0xFF).toByte()
            out[base + 1] = ((st.predictor ushr 8) and 0xFF).toByte()
            out[base + 2] = (st.stepIndex and 0xFF).toByte()
            out[base + 3] = 0

            var pred = st.predictor
            var idx = st.stepIndex

            for (i in 0 until frames) {
                val sample = pcm[i * channels + ch].toInt()
                var step = IMA_STEP_TABLE[idx]
                var diff = sample - pred
                var nibble = 0
                if (diff < 0) {
                    nibble = 8
                    diff = -diff
                }
                var delta = step shr 3
                if (diff >= step) {
                    nibble = nibble or 4
                    diff -= step
                    delta += step
                }
                step = step shr 1
                if (diff >= step) {
                    nibble = nibble or 2
                    diff -= step
                    delta += step
                }
                step = step shr 1
                if (diff >= step) {
                    nibble = nibble or 1
                    delta += step
                }
                pred = if ((nibble and 8) != 0) pred - delta else pred + delta
                pred = clamp16(pred)
                idx = clampIdx(idx + IMA_INDEX_TABLE[nibble])

                val bytePos = base + 4 + (i ushr 1)
                if ((i and 1) == 0) {
                    out[bytePos] = (nibble and 0x0F).toByte()
                } else {
                    out[bytePos] = (out[bytePos].toInt() or ((nibble and 0x0F) shl 4)).toByte()
                }
            }
            st.predictor = pred
            st.stepIndex = idx
        }
        return out
    }

    private fun decodeImaAdpcm(
        data: ByteArray,
        offset: Int,
        length: Int,
        channels: Int,
        frames: Int
    ): ShortArray? {
        val nibBytesPerCh = (frames + 1) / 2
        val blockSizePerCh = 4 + nibBytesPerCh
        if (length < blockSizePerCh * channels) return null

        val out = ShortArray(frames * channels)
        for (ch in 0 until channels) {
            val base = offset + ch * blockSizePerCh
            val pLow = data[base].toInt() and 0xFF
            val pHigh = data[base + 1].toInt()
            var pred = (pHigh shl 8) or pLow
            var idx = clampIdx(data[base + 2].toInt() and 0xFF)

            for (i in 0 until frames) {
                val b = data[base + 4 + (i ushr 1)].toInt() and 0xFF
                val nibble = if ((i and 1) == 0) (b and 0x0F) else ((b ushr 4) and 0x0F)
                val step = IMA_STEP_TABLE[idx]
                var delta = step shr 3
                if ((nibble and 4) != 0) delta += step
                if ((nibble and 2) != 0) delta += step shr 1
                if ((nibble and 1) != 0) delta += step shr 2
                pred = if ((nibble and 8) != 0) pred - delta else pred + delta
                pred = clamp16(pred)
                idx = clampIdx(idx + IMA_INDEX_TABLE[nibble])
                out[i * channels + ch] = pred.toShort()
            }
        }
        return out
    }

    fun buildAudioPacket(
        codec: Int,
        channels: Int,
        sampleRate: Int,
        frameCount: Int,
        seq: Long,
        timestampMs: Long,
        flags: Int,
        payload: ByteArray
    ): ByteArray {
        val out = ByteArray(HEADER_SIZE + payload.size)
        out[0] = MAGIC_0
        out[1] = MAGIC_1
        out[2] = (0x10 or (flags and 0x0F)).toByte()
        out[3] = codec.toByte()
        out[4] = channels.toByte()
        out[5] = rateToCode(sampleRate).toByte()
        out[6] = (frameCount and 0xFF).toByte()
        out[7] = ((frameCount ushr 8) and 0xFF).toByte()
        out[8] = (seq and 0xFF).toByte()
        out[9] = ((seq ushr 8) and 0xFF).toByte()
        out[10] = ((seq ushr 16) and 0xFF).toByte()
        out[11] = ((seq ushr 24) and 0xFF).toByte()
        out[12] = (timestampMs and 0xFF).toByte()
        out[13] = ((timestampMs ushr 8) and 0xFF).toByte()
        out[14] = ((timestampMs ushr 16) and 0xFF).toByte()
        out[15] = ((timestampMs ushr 24) and 0xFF).toByte()
        System.arraycopy(payload, 0, out, HEADER_SIZE, payload.size)
        return out
    }

    fun pcmShortsToBytesLE(pcm: ShortArray): ByteArray {
        val out = ByteArray(pcm.size * 2)
        for (i in pcm.indices) {
            val v = pcm[i].toInt()
            out[i * 2] = (v and 0xFF).toByte()
            out[i * 2 + 1] = ((v ushr 8) and 0xFF).toByte()
        }
        return out
    }

    fun parseAudioPacket(buf: ByteArray, length: Int = buf.size, opus:OpusStream?=null): DecodedPacket? {
        if (length < HEADER_SIZE) return null
        if (buf[0] != MAGIC_0 || buf[1] != MAGIC_1) return null
        val verFlags = buf[2].toInt() and 0xFF
        if ((verFlags and 0xF0) != 0x10) return null
        val flags = verFlags and 0x0F
        val codec = buf[3].toInt() and 0xFF
        val channels = buf[4].toInt() and 0xFF
        val sampleRate = codeToRate(buf[5].toInt() and 0xFF)
        val frameCount = (buf[6].toInt() and 0xFF) or ((buf[7].toInt() and 0xFF) shl 8)
        val seq = ((buf[8].toLong() and 0xFF) or
            ((buf[9].toLong() and 0xFF) shl 8) or
            ((buf[10].toLong() and 0xFF) shl 16) or
            ((buf[11].toLong() and 0xFF) shl 24))
        val timestampMs = ((buf[12].toLong() and 0xFF) or
            ((buf[13].toLong() and 0xFF) shl 8) or
            ((buf[14].toLong() and 0xFF) shl 16) or
            ((buf[15].toLong() and 0xFF) shl 24))

        if (channels != 1 && channels != 2) return null
        if(frameCount !in 1..1920)return null
        val payloadLen = length - HEADER_SIZE

        val pcm: ShortArray = when {
            (flags and FLAG_SILENCE) != 0 -> ShortArray(frameCount * channels)
            codec == CODEC_PCM -> {
                val expected = frameCount * channels * 2
                if (payloadLen < expected) return null
                ShortArray(frameCount * channels).also { arr ->
                    for (i in arr.indices) {
                        val b0 = buf[HEADER_SIZE + i * 2].toInt() and 0xFF
                        val b1 = buf[HEADER_SIZE + i * 2 + 1].toInt()
                        arr[i] = ((b1 shl 8) or b0).toShort()
                    }
                }
            }
            codec==3 && opus!=null -> {
                val arr=opus.process(buf.copyOfRange(HEADER_SIZE,length))?:return null
                if(arr.size!=frameCount*channels*2)return null
                ShortArray(arr.size/2).also{ java.nio.ByteBuffer.wrap(arr).order(java.nio.ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(it) }
            }
            codec == CODEC_ADPCM -> {
                decodeImaAdpcm(buf, HEADER_SIZE, payloadLen, channels, frameCount) ?: return null
            }
            else -> return null
        }

        val pcm48Stereo: ShortArray = if (sampleRate == 48000 && channels == 2) {
            pcm
        } else if (sampleRate == 24000) {
            val out = ShortArray(frameCount * 4)
            for (i in 0 until frameCount) {
                val l0 = if (channels == 2) pcm[i * 2].toInt() else pcm[i].toInt()
                val r0 = if (channels == 2) pcm[i * 2 + 1].toInt() else l0
                val next = min(i + 1, frameCount - 1)
                val l1 = if (channels == 2) pcm[next * 2].toInt() else pcm[next].toInt()
                val r1 = if (channels == 2) pcm[next * 2 + 1].toInt() else l1
                out[i * 4] = l0.toShort()
                out[i * 4 + 1] = r0.toShort()
                out[i * 4 + 2] = ((l0 + l1) shr 1).toShort()
                out[i * 4 + 3] = ((r0 + r1) shr 1).toShort()
            }
            out
        } else if (channels == 1) {
            val out = ShortArray(frameCount * 2)
            for (i in 0 until frameCount) {
                out[i * 2] = pcm[i]
                out[i * 2 + 1] = pcm[i]
            }
            out
        } else {
            pcm
        }

        return DecodedPacket(flags, codec, channels, sampleRate, frameCount, seq, timestampMs, pcm48Stereo)
    }

    fun computeSpectrumBars(pcm: ShortArray, channels: Int, barCount: Int = 24): List<Float> {
        val frames = pcm.size / channels
        if (frames <= 0) return List(barCount) { 0.04f }
        val stride = maxOf(1, frames / barCount)
        val out = ArrayList<Float>(barCount)
        for (b in 0 until barCount) {
            var peak = 0f
            val start = b * stride
            val end = min(frames, start + stride)
            for (f in start until end) {
                val v = abs(pcm[f * channels].toInt()) / 32768f
                if (v > peak) peak = v
            }
            out.add(min(1f, maxOf(0.04f, peak)))
        }
        return out
    }

    fun normalizeTargetUrl(rawInput: String): ParsedTarget? {
        var s = rawInput.trim()
        if (s.isEmpty()) return null

        // Support bare Cloudflare quick-tunnel slug e.g. "unified-spirituality-aim-apnic"
        val slugRegex = Regex("^[a-z0-9-]+-[a-z0-9-]+$", RegexOption.IGNORE_CASE)
        if (slugRegex.matches(s) && !s.contains('.')) {
            val host = "${s.lowercase()}.trycloudflare.com"
            return ParsedTarget("wss://$host", true, host, 443)
        }

        if (s.startsWith("https://", ignoreCase = true)) {
            s = "wss://" + s.substring(8)
        } else if (s.startsWith("http://", ignoreCase = true)) {
            s = "ws://" + s.substring(7)
        } else if (!s.startsWith("ws://", ignoreCase = true) && !s.startsWith("wss://", ignoreCase = true)) {
            val ipRegex = Regex("^\\d{1,3}(\\.\\d{1,3}){3}(:\\d+)?$")
            s = when {
                ipRegex.matches(s) -> if (s.contains(':')) "ws://$s" else "ws://$s:48102"
                s.endsWith(".trycloudflare.com", ignoreCase = true) ||
                    s.endsWith(".serveousercontent.com", ignoreCase = true) ||
                    s.endsWith(".serveo.net", ignoreCase = true) ||
                    s.endsWith(".lhr.life", ignoreCase = true) -> "wss://$s"
                s.contains(':') -> "ws://$s"
                else -> "ws://$s:48102"
            }
        }

        return try {
            val uri = java.net.URI(s)
            val scheme = uri.scheme?.lowercase() ?: "ws"
            val host = uri.host ?: return null
            val port = if (uri.port > 0) uri.port else if (scheme == "wss") 443 else 80
            val isInternet = scheme == "wss" ||
                host.endsWith(".trycloudflare.com", ignoreCase = true) ||
                host.endsWith(".serveousercontent.com", ignoreCase = true) ||
                host.endsWith(".serveo.net", ignoreCase = true) ||
                host.endsWith(".lhr.life", ignoreCase = true)
            ParsedTarget(s, isInternet, host, port)
        } catch (_: Exception) {
            null
        }
    }

    data class ParsedTarget(
        val wsUrl: String,
        val isInternet: Boolean,
        val host: String,
        val port: Int
    )
}
