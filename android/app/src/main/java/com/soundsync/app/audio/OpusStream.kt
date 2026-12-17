package com.soundsync.app.audio

import android.media.MediaCodec
import android.media.MediaFormat
import java.nio.ByteBuffer
import java.nio.ByteOrder

// Raw 20 ms stereo Opus frames. One codec per stream, released on disconnect.
class OpusStream(private val encode:Boolean) : AutoCloseable {
    private val codec = if(encode) MediaCodec.createEncoderByType("audio/opus") else MediaCodec.createDecoderByType("audio/opus")
    private val info=MediaCodec.BufferInfo()
    private var pts=0L
    init {
        val format=MediaFormat.createAudioFormat("audio/opus",48000,2)
        if(encode) format.setInteger(MediaFormat.KEY_BIT_RATE,112000)
        else {
            val head=ByteBuffer.allocate(19).order(ByteOrder.LITTLE_ENDIAN)
            head.put("OpusHead".toByteArray()).put(1).put(2).putShort(0).putInt(48000).putShort(0).put(0)
            head.flip()
            format.setByteBuffer("csd-0",head)
            format.setByteBuffer("csd-1",ByteBuffer.wrap(ByteArray(8)))
            format.setByteBuffer("csd-2",ByteBuffer.wrap(ByteArray(8)))
        }
        codec.configure(format,null,null,if(encode)MediaCodec.CONFIGURE_FLAG_ENCODE else 0)
        codec.start()
    }
    @Synchronized fun process(bytes:ByteArray):ByteArray? {
        val i=codec.dequeueInputBuffer(4000)
        if(i>=0){
            codec.getInputBuffer(i)!!.apply { clear();put(bytes) }
            codec.queueInputBuffer(i,0,bytes.size,pts,0);pts+=20000
        }
        repeat(4){
            val j=codec.dequeueOutputBuffer(info,5000)
            if(j==MediaCodec.INFO_TRY_AGAIN_LATER)return null
            if(j>=0){
                try{
                    if(info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG==0 && info.size>0){
                        return ByteArray(info.size).also { codec.getOutputBuffer(j)!!.get(it) }
                    }
                }finally{codec.releaseOutputBuffer(j,false)}
            }
        }
        return null
    }
    @Synchronized override fun close(){runCatching { codec.stop() };codec.release()}
}
