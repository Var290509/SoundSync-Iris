'use strict';

// Sound Sync Binary Wire Protocol (SS01) & IMA-ADPCM Codec
// 16-byte Little-Endian Header:
//   0..1  : Magic 'S' 'S' (0x53, 0x53)
//   2     : Version/Flags (0x10 = v1 host->client, 0x11 = v1 client->host mic)
//   3     : Codec (1 = PCM_S16LE, 2 = IMA_ADPCM)
//   4     : Channels (1 or 2)
//   5     : SampleRate Code (1 = 48000, 2 = 24000, 3 = 44100)
//   6..7  : FrameCount (uint16 LE, samples per channel)
//   8..11 : Seq (uint32 LE)
//   12..15: TimestampMs (uint32 LE)

const MAGIC_0 = 0x53; // 'S'
const MAGIC_1 = 0x53; // 'S'
const HEADER_SIZE = 16;

const CODEC_PCM = 1;
const CODEC_ADPCM = 2;

const RATE_CODE_48000 = 1;
const RATE_CODE_24000 = 2;
const RATE_CODE_44100 = 3;

const FLAG_CLIENT_AUDIO = 0x01;
const FLAG_SILENCE = 0x02;

const IMA_INDEX_TABLE = new Int8Array([
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8
]);

const IMA_STEP_TABLE = new Int32Array([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
]);

function rateToCode(rate) {
  if (rate === 24000) return RATE_CODE_24000;
  if (rate === 44100) return RATE_CODE_44100;
  return RATE_CODE_48000;
}

function codeToRate(code) {
  if (code === RATE_CODE_24000) return 24000;
  if (code === RATE_CODE_44100) return 44100;
  return 48000;
}

function clamp16(v) {
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return v;
}

function clampIdx(idx) {
  if (idx < 0) return 0;
  if (idx > 88) return 88;
  return idx;
}

/**
 * Downsample 48kHz interleaved Int16 PCM to 24kHz (simple 2-tap anti-alias average)
 * and optionally convert stereo -> mono.
 */
function convertPcmFormat(srcInt16, srcChannels, srcRate, dstChannels, dstRate) {
  if (srcChannels === dstChannels && srcRate === dstRate) {
    return srcInt16;
  }
  const srcFrames = (srcInt16.length / srcChannels) | 0;
  const stepRate = srcRate === 48000 && dstRate === 24000 ? 2 : 1;
  const dstFrames = (srcFrames / stepRate) | 0;
  const out = new Int16Array(dstFrames * dstChannels);

  for (let i = 0; i < dstFrames; i++) {
    const si = i * stepRate;
    let l = 0;
    let r = 0;
    if (stepRate === 2) {
      if (srcChannels === 2) {
        l = (srcInt16[si * 2] + srcInt16[(si + 1) * 2]) >> 1;
        r = (srcInt16[si * 2 + 1] + srcInt16[(si + 1) * 2 + 1]) >> 1;
      } else {
        l = (srcInt16[si] + srcInt16[si + 1]) >> 1;
        r = l;
      }
    } else {
      if (srcChannels === 2) {
        l = srcInt16[si * 2];
        r = srcInt16[si * 2 + 1];
      } else {
        l = srcInt16[si];
        r = l;
      }
    }
    if (dstChannels === 1) {
      out[i] = (l + r) >> 1;
    } else {
      out[i * 2] = l;
      out[i * 2 + 1] = r;
    }
  }
  return out;
}

/**
 * Encode interleaved Int16 PCM into planar IMA-ADPCM block payload.
 * Layout per channel: [int16 predictor, uint8 stepIndex, uint8 reserved] + N/2 nibble bytes
 * (low nibble = even sample, high nibble = odd sample).
 */
function encodeImaAdpcm(pcmInt16, channels, states) {
  const frames = (pcmInt16.length / channels) | 0;
  const nibbleBytesPerCh = Math.ceil(frames / 2);
  const blockSizePerCh = 4 + nibbleBytesPerCh;
  const out = Buffer.allocUnsafe(blockSizePerCh * channels);

  for (let ch = 0; ch < channels; ch++) {
    const st = states[ch] || (states[ch] = { predictor: 0, stepIndex: 0 });
    const base = ch * blockSizePerCh;
    out.writeInt16LE(st.predictor, base);
    out.writeUInt8(st.stepIndex, base + 2);
    out.writeUInt8(0, base + 3);

    let pred = st.predictor;
    let idx = st.stepIndex;

    for (let i = 0; i < frames; i++) {
      const sample = pcmInt16[i * channels + ch];
      let step = IMA_STEP_TABLE[idx];
      let diff = sample - pred;
      let nibble = 0;
      if (diff < 0) {
        nibble = 8;
        diff = -diff;
      }
      let delta = step >> 3;
      if (diff >= step) {
        nibble |= 4;
        diff -= step;
        delta += step;
      }
      step >>= 1;
      if (diff >= step) {
        nibble |= 2;
        diff -= step;
        delta += step;
      }
      step >>= 1;
      if (diff >= step) {
        nibble |= 1;
        delta += step;
      }
      if (nibble & 8) pred -= delta;
      else pred += delta;
      pred = clamp16(pred);
      idx = clampIdx(idx + IMA_INDEX_TABLE[nibble]);

      const bytePos = base + 4 + (i >> 1);
      if ((i & 1) === 0) {
        out[bytePos] = nibble & 0x0f;
      } else {
        out[bytePos] |= (nibble & 0x0f) << 4;
      }
    }

    st.predictor = pred;
    st.stepIndex = idx;
  }

  return out;
}

/**
 * Decode planar IMA-ADPCM payload back to interleaved Int16 PCM.
 */
function decodeImaAdpcm(payload, channels, frames) {
  const nibbleBytesPerCh = Math.ceil(frames / 2);
  const blockSizePerCh = 4 + nibbleBytesPerCh;
  if (payload.length < blockSizePerCh * channels) return null;

  const out = new Int16Array(frames * channels);

  for (let ch = 0; ch < channels; ch++) {
    const base = ch * blockSizePerCh;
    let pred = payload.readInt16LE(base);
    let idx = clampIdx(payload.readUInt8(base + 2));

    for (let i = 0; i < frames; i++) {
      const b = payload[base + 4 + (i >> 1)];
      const nibble = (i & 1) === 0 ? (b & 0x0f) : ((b >> 4) & 0x0f);
      const step = IMA_STEP_TABLE[idx];
      let delta = step >> 3;
      if (nibble & 4) delta += step;
      if (nibble & 2) delta += step >> 1;
      if (nibble & 1) delta += step >> 2;
      if (nibble & 8) pred -= delta;
      else pred += delta;
      pred = clamp16(pred);
      idx = clampIdx(idx + IMA_INDEX_TABLE[nibble]);

      out[i * channels + ch] = pred;
    }
  }

  return out;
}

function buildAudioPacket({ codec, channels, sampleRate, frameCount, seq, timestampMs, flags = 0, payload }) {
  const pkt = Buffer.allocUnsafe(HEADER_SIZE + payload.length);
  pkt[0] = MAGIC_0;
  pkt[1] = MAGIC_1;
  pkt[2] = 0x10 | (flags & 0x0f);
  pkt[3] = codec;
  pkt[4] = channels;
  pkt[5] = rateToCode(sampleRate);
  pkt.writeUInt16LE(frameCount, 6);
  pkt.writeUInt32LE(seq >>> 0, 8);
  pkt.writeUInt32LE(timestampMs >>> 0, 12);
  payload.copy(pkt, HEADER_SIZE);
  return pkt;
}

function parseAudioPacket(buf,opus) {
  if (!buf || buf.length < HEADER_SIZE) return null;
  if (buf[0] !== MAGIC_0 || buf[1] !== MAGIC_1) return null;
  const verFlags = buf[2];
  if ((verFlags & 0xf0) !== 0x10) return null;
  const flags = verFlags & 0x0f;
  const codec = buf[3];
  const channels = buf[4];
  const sampleRate = codeToRate(buf[5]);
  const frameCount = buf.readUInt16LE(6);
  const seq = buf.readUInt32LE(8);
  const timestampMs = buf.readUInt32LE(12);
  const payload = buf.subarray(HEADER_SIZE);

  if(!frameCount||frameCount>1920||channels!==1&&channels!==2)return null;

  let pcmInt16 = null;
  if (flags & FLAG_SILENCE) {
    pcmInt16 = new Int16Array(frameCount * channels);
  } else if (codec === CODEC_PCM) {
    const expectedBytes = frameCount * channels * 2;
    if (payload.length < expectedBytes) return null;
    pcmInt16 = new Int16Array(frameCount * channels);
    for (let i = 0; i < pcmInt16.length; i++) {
      pcmInt16[i] = payload.readInt16LE(i * 2);
    }
  } else if(codec===3&&opus){
    try{const bytes=opus.decode(payload);pcmInt16=new Int16Array(bytes.buffer,bytes.byteOffset,bytes.length/2)}catch{return null}
  } else if (codec === CODEC_ADPCM) {
    pcmInt16 = decodeImaAdpcm(payload, channels, frameCount);
    if (!pcmInt16) return null;
  } else {
    return null;
  }

  // Normalize to 48kHz stereo Int16 for consistent WASAPI playback
  let pcm48Stereo = pcmInt16;
  if (sampleRate !== 48000 || channels !== 2) {
    const ratio = Math.round(48000 / sampleRate);
    const outFrames = frameCount * (ratio >= 1 ? ratio : 1);
    pcm48Stereo = new Int16Array(outFrames * 2);
    if (sampleRate === 24000) {
      for (let i = 0; i < frameCount; i++) {
        const l0 = channels === 2 ? pcmInt16[i * 2] : pcmInt16[i];
        const r0 = channels === 2 ? pcmInt16[i * 2 + 1] : l0;
        const nextIdx = Math.min(i + 1, frameCount - 1);
        const l1 = channels === 2 ? pcmInt16[nextIdx * 2] : pcmInt16[nextIdx];
        const r1 = channels === 2 ? pcmInt16[nextIdx * 2 + 1] : l1;
        pcm48Stereo[i * 4] = l0;
        pcm48Stereo[i * 4 + 1] = r0;
        pcm48Stereo[i * 4 + 2] = (l0 + l1) >> 1;
        pcm48Stereo[i * 4 + 3] = (r0 + r1) >> 1;
      }
    } else if (channels === 1) {
      for (let i = 0; i < frameCount; i++) {
        pcm48Stereo[i * 2] = pcmInt16[i];
        pcm48Stereo[i * 2 + 1] = pcmInt16[i];
      }
    }
  }

  return {
    flags,
    codec,
    channels,
    sampleRate,
    frameCount,
    seq,
    timestampMs,
    pcmInt16,
    pcm48Stereo
  };
}

function computeMeterAndSpectrum(pcmInt16, channels) {
  let sumSq = 0;
  let peak = 0;
  const len = pcmInt16.length;
  const step = Math.max(1, (len / 240) | 0);
  let count = 0;
  for (let i = 0; i < len; i += step) {
    const s = pcmInt16[i] / 32768.0;
    const abs = s < 0 ? -s : s;
    if (abs > peak) peak = abs;
    sumSq += s * s;
    count++;
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;

  // Compute 24 waveform preview bars normalized 0..1
  const bars = [];
  const barCount = 24;
  const frames = (len / channels) | 0;
  const stride = Math.max(1, (frames / barCount) | 0);
  for (let b = 0; b < barCount; b++) {
    let bPeak = 0;
    const start = b * stride;
    const end = Math.min(frames, start + stride);
    for (let f = start; f < end; f++) {
      const idx = f * channels;
      const v = Math.abs(pcmInt16[idx]) / 32768.0;
      if (v > bPeak) bPeak = v;
    }
    bars.push(Math.min(1, Math.round(bPeak * 1000) / 1000));
  }

  return { rms, peak, bars };
}

module.exports = {
  HEADER_SIZE,
  CODEC_PCM,
  CODEC_ADPCM,
  FLAG_CLIENT_AUDIO,
  FLAG_SILENCE,
  convertPcmFormat,
  encodeImaAdpcm,
  decodeImaAdpcm,
  buildAudioPacket,
  parseAudioPacket,
  computeMeterAndSpectrum,
  clamp16
};
