// Sound Sync - Native Windows WASAPI Audio Engine
// Supports:
//   --list-devices
//   --capture --mode loopback|mic [--device <id|default>] [--rate 48000] [--channels 2]
//   --play [--device <id|default>] [--rate 48000] [--channels 2]
//
// Outputs/reads raw 16-bit signed little-endian PCM on stdout/stdin.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <functiondiscoverykeys_devpkey.h>
#include <avrt.h>
#include <mmsystem.h>
#include <io.h>
#include <fcntl.h>

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cmath>
#include <string>
#include <vector>
#include <algorithm>
#include <atomic>

#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "uuid.lib")
#pragma comment(lib, "avrt.lib")
#pragma comment(lib, "winmm.lib")

// KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = {00000003-0000-0010-8000-00aa00389b71}
static const GUID kSubTypeFloat = {
    0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}
};
// KSDATAFORMAT_SUBTYPE_PCM = {00000001-0000-0010-8000-00aa00389b71}
static const GUID kSubTypePcm = {
    0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}
};

static std::string WideToUtf8(const wchar_t* wstr) {
    if (!wstr || !*wstr) return "";
    int len = WideCharToMultiByte(CP_UTF8, 0, wstr, -1, nullptr, 0, nullptr, nullptr);
    if (len <= 1) return "";
    std::string out(len - 1, '\0');
    WideCharToMultiByte(CP_UTF8, 0, wstr, -1, &out[0], len, nullptr, nullptr);
    return out;
}

static std::wstring Utf8ToWide(const std::string& str) {
    if (str.empty()) return L"";
    int len = MultiByteToWideChar(CP_UTF8, 0, str.c_str(), -1, nullptr, 0);
    if (len <= 1) return L"";
    std::wstring out(len - 1, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, str.c_str(), -1, &out[0], len);
    return out;
}

static std::string EscapeJson(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
        }
    }
    return out;
}

struct DeviceInfo {
    std::string id;
    std::string name;
    bool isDefault = false;
};

static std::string GetDeviceIdUtf8(IMMDevice* dev) {
    LPWSTR wid = nullptr;
    if (FAILED(dev->GetId(&wid)) || !wid) return "";
    std::string res = WideToUtf8(wid);
    CoTaskMemFree(wid);
    return res;
}

static std::string GetDeviceNameUtf8(IMMDevice* dev) {
    IPropertyStore* props = nullptr;
    if (FAILED(dev->OpenPropertyStore(STGM_READ, &props)) || !props) return "Unknown Audio Device";
    PROPVARIANT varName;
    PropVariantInit(&varName);
    std::string name = "Unknown Audio Device";
    if (SUCCEEDED(props->GetValue(PKEY_Device_FriendlyName, &varName)) && varName.vt == VT_LPWSTR && varName.pwszVal) {
        name = WideToUtf8(varName.pwszVal);
    }
    PropVariantClear(&varName);
    props->Release();
    return name;
}

static std::vector<DeviceInfo> EnumDevices(IMMDeviceEnumerator* enumerator, EDataFlow flow) {
    std::vector<DeviceInfo> list;
    std::string defaultId;
    IMMDevice* defDev = nullptr;
    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(flow, eConsole, &defDev)) && defDev) {
        defaultId = GetDeviceIdUtf8(defDev);
        defDev->Release();
    }

    IMMDeviceCollection* col = nullptr;
    if (FAILED(enumerator->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &col)) || !col) {
        return list;
    }
    UINT count = 0;
    col->GetCount(&count);
    for (UINT i = 0; i < count; ++i) {
        IMMDevice* dev = nullptr;
        if (SUCCEEDED(col->Item(i, &dev)) && dev) {
            DeviceInfo info;
            info.id = GetDeviceIdUtf8(dev);
            info.name = GetDeviceNameUtf8(dev);
            info.isDefault = (!defaultId.empty() && info.id == defaultId);
            list.push_back(std::move(info));
            dev->Release();
        }
    }
    col->Release();
    return list;
}

static int CmdListDevices(IMMDeviceEnumerator* enumerator) {
    auto renders = EnumDevices(enumerator, eRender);
    auto captures = EnumDevices(enumerator, eCapture);

    std::printf("{\"renderDevices\":[");
    for (size_t i = 0; i < renders.size(); ++i) {
        if (i > 0) std::printf(",");
        std::printf("{\"id\":\"%s\",\"name\":\"%s\",\"isDefault\":%s}",
                    EscapeJson(renders[i].id).c_str(),
                    EscapeJson(renders[i].name).c_str(),
                    renders[i].isDefault ? "true" : "false");
    }
    std::printf("],\"captureDevices\":[");
    for (size_t i = 0; i < captures.size(); ++i) {
        if (i > 0) std::printf(",");
        std::printf("{\"id\":\"%s\",\"name\":\"%s\",\"isDefault\":%s}",
                    EscapeJson(captures[i].id).c_str(),
                    EscapeJson(captures[i].name).c_str(),
                    captures[i].isDefault ? "true" : "false");
    }
    std::printf("]}\n");
    std::fflush(stdout);
    return 0;
}

static bool IsFloatFormat(const WAVEFORMATEX* wf) {
    if (wf->wFormatTag == WAVE_FORMAT_IEEE_FLOAT) return true;
    if (wf->wFormatTag == WAVE_FORMAT_EXTENSIBLE) {
        const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(wf);
        return memcmp(&ext->SubFormat, &kSubTypeFloat, sizeof(GUID)) == 0;
    }
    return false;
}

static bool IsPcmFormat(const WAVEFORMATEX* wf) {
    if (wf->wFormatTag == WAVE_FORMAT_PCM) return true;
    if (wf->wFormatTag == WAVE_FORMAT_EXTENSIBLE) {
        const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(wf);
        return memcmp(&ext->SubFormat, &kSubTypePcm, sizeof(GUID)) == 0;
    }
    return false;
}

static float ClampFloat(float v) {
    if (v > 1.0f) return 1.0f;
    if (v < -1.0f) return -1.0f;
    return v;
}

static int16_t FloatToInt16(float v) {
    v = ClampFloat(v);
    int val = static_cast<int>(std::lrintf(v * 32767.0f));
    if (val > 32767) val = 32767;
    if (val < -32768) val = -32768;
    return static_cast<int16_t>(val);
}

// Converts an incoming audio frame buffer in native WASAPI format to normalized stereo float32 frames.
static void ConvertInputToStereoFloat(const uint8_t* data, UINT32 numFrames, const WAVEFORMATEX* wf, bool isSilent, std::vector<float>& outStereo) {
    outStereo.resize(static_cast<size_t>(numFrames) * 2);
    if (isSilent || !data) {
        std::fill(outStereo.begin(), outStereo.end(), 0.0f);
        return;
    }
    const UINT32 ch = wf->nChannels;
    const bool isFloat = IsFloatFormat(wf);
    const bool isPcm = IsPcmFormat(wf);
    const UINT16 bps = wf->wBitsPerSample;

    for (UINT32 f = 0; f < numFrames; ++f) {
        float l = 0.0f;
        float r = 0.0f;
        const size_t frameByteOffset = static_cast<size_t>(f) * wf->nBlockAlign;
        if (isFloat && bps == 32) {
            const float* fp = reinterpret_cast<const float*>(data + frameByteOffset);
            l = (ch >= 1) ? fp[0] : 0.0f;
            r = (ch >= 2) ? fp[1] : l;
        } else if (isPcm && bps == 16) {
            const int16_t* ip = reinterpret_cast<const int16_t*>(data + frameByteOffset);
            l = (ch >= 1) ? (ip[0] / 32768.0f) : 0.0f;
            r = (ch >= 2) ? (ip[1] / 32768.0f) : l;
        } else if (isPcm && bps == 32) {
            const int32_t* ip = reinterpret_cast<const int32_t*>(data + frameByteOffset);
            l = (ch >= 1) ? static_cast<float>(ip[0] / 2147483648.0) : 0.0f;
            r = (ch >= 2) ? static_cast<float>(ip[1] / 2147483648.0) : l;
        } else if (isPcm && bps == 24) {
            for (UINT32 c = 0; c < std::min<UINT32>(ch, 2); ++c) {
                const uint8_t* p = data + frameByteOffset + c * 3;
                int32_t v = (static_cast<int32_t>(p[0])) |
                            (static_cast<int32_t>(p[1]) << 8) |
                            (static_cast<int32_t>(static_cast<int8_t>(p[2])) << 16);
                float fv = static_cast<float>(v / 8388608.0);
                if (c == 0) l = fv;
                else r = fv;
            }
            if (ch == 1) r = l;
        }
        outStereo[static_cast<size_t>(f) * 2] = l;
        outStereo[static_cast<size_t>(f) * 2 + 1] = r;
    }
}

// Simple streaming linear resampler from srcRate -> dstRate (stereo float32 -> int16 interleaved)
class StereoResampler {
public:
    StereoResampler(uint32_t srcRate, uint32_t dstRate, uint32_t dstChannels)
        : srcRate_(srcRate), dstRate_(dstRate), dstChannels_(dstChannels) {}

    void Process(const float* inStereo, size_t inFrames, std::vector<int16_t>& outPcm) {
        if (inFrames == 0) return;

        if (srcRate_ == dstRate_) {
            outPcm.reserve(outPcm.size() + inFrames * dstChannels_);
            for (size_t i = 0; i < inFrames; ++i) {
                float l = inStereo[i * 2];
                float r = inStereo[i * 2 + 1];
                if (dstChannels_ == 1) {
                    outPcm.push_back(FloatToInt16(0.5f * (l + r)));
                } else {
                    outPcm.push_back(FloatToInt16(l));
                    outPcm.push_back(FloatToInt16(r));
                }
            }
            return;
        }

        // Append into history buffer starting with last sample
        const double step = static_cast<double>(srcRate_) / static_cast<double>(dstRate_);
        std::vector<float> buf;
        buf.reserve((inFrames + 1) * 2);
        buf.push_back(prevL_);
        buf.push_back(prevR_);
        buf.insert(buf.end(), inStereo, inStereo + inFrames * 2);

        // pos_ is relative to buf[1], i.e. 0.0 == first new frame, -1.0 == prev frame
        while (pos_ <= static_cast<double>(inFrames - 1)) {
            double idxD = pos_ + 1.0;
            if (idxD < 0.0) idxD = 0.0;
            size_t i0 = static_cast<size_t>(idxD);
            size_t i1 = std::min(i0 + 1, inFrames);
            double frac = idxD - static_cast<double>(i0);

            float l = static_cast<float>(buf[i0 * 2] * (1.0 - frac) + buf[i1 * 2] * frac);
            float r = static_cast<float>(buf[i0 * 2 + 1] * (1.0 - frac) + buf[i1 * 2 + 1] * frac);
            if (dstChannels_ == 1) {
                outPcm.push_back(FloatToInt16(0.5f * (l + r)));
            } else {
                outPcm.push_back(FloatToInt16(l));
                outPcm.push_back(FloatToInt16(r));
            }
            pos_ += step;
        }
        pos_ -= static_cast<double>(inFrames);
        prevL_ = inStereo[(inFrames - 1) * 2];
        prevR_ = inStereo[(inFrames - 1) * 2 + 1];
    }

private:
    uint32_t srcRate_;
    uint32_t dstRate_;
    uint32_t dstChannels_;
    double pos_ = 0.0;
    float prevL_ = 0.0f;
    float prevR_ = 0.0f;
};

static IMMDevice* ResolveDevice(IMMDeviceEnumerator* enumerator, EDataFlow flow, const std::string& deviceId) {
    IMMDevice* dev = nullptr;
    if (deviceId.empty() || deviceId == "default") {
        if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(flow, eConsole, &dev))) {
            return dev;
        }
        return nullptr;
    }
    std::wstring wId = Utf8ToWide(deviceId);
    if (SUCCEEDED(enumerator->GetDevice(wId.c_str(), &dev))) {
        return dev;
    }
    return nullptr;
}

static bool WriteAllStdout(const void* buf, size_t bytes) {
    const uint8_t* p = static_cast<const uint8_t*>(buf);
    size_t sent = 0;
    while (sent < bytes) {
        size_t chunk = bytes - sent;
        size_t written = std::fwrite(p + sent, 1, chunk, stdout);
        if (written == 0) return false;
        sent += written;
    }
    std::fflush(stdout);
    return true;
}

static int CmdCapture(IMMDeviceEnumerator* enumerator, bool isLoopback, const std::string& deviceId, uint32_t outRate, uint32_t outChannels) {
    _setmode(_fileno(stdout), _O_BINARY);

    EDataFlow flow = isLoopback ? eRender : eCapture;
    IMMDevice* dev = ResolveDevice(enumerator, flow, deviceId);
    if (!dev) {
        std::fprintf(stderr, "ERR: Could not open audio endpoint.\n");
        return 2;
    }

    std::string devName = GetDeviceNameUtf8(dev);
    std::fprintf(stderr, "INFO: Capturing (%s) from: %s\n", isLoopback ? "loopback" : "mic", devName.c_str());

    IAudioClient* audioClient = nullptr;
    HRESULT hr = dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&audioClient));
    if (FAILED(hr) || !audioClient) {
        std::fprintf(stderr, "ERR: Activate IAudioClient failed: 0x%08lx\n", hr);
        dev->Release();
        return 3;
    }

    WAVEFORMATEX* mixFmt = nullptr;
    hr = audioClient->GetMixFormat(&mixFmt);
    if (FAILED(hr) || !mixFmt) {
        std::fprintf(stderr, "ERR: GetMixFormat failed: 0x%08lx\n", hr);
        audioClient->Release();
        dev->Release();
        return 4;
    }

    std::fprintf(stderr, "INFO: MixFormat rate=%lu ch=%u bps=%u align=%u tag=0x%x\n",
                 mixFmt->nSamplesPerSec, mixFmt->nChannels, mixFmt->wBitsPerSample, mixFmt->nBlockAlign, mixFmt->wFormatTag);

    DWORD flags = isLoopback ? AUDCLNT_STREAMFLAGS_LOOPBACK : 0;
    REFERENCE_TIME bufferDuration = 150000; // Request 15 ms shared-mode capture
    hr = audioClient->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, bufferDuration, 0, mixFmt, nullptr);
    if (FAILED(hr)) {
        std::fprintf(stderr, "ERR: IAudioClient::Initialize failed: 0x%08lx\n", hr);
        CoTaskMemFree(mixFmt);
        audioClient->Release();
        dev->Release();
        return 5;
    }

    IAudioCaptureClient* captureClient = nullptr;
    hr = audioClient->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(&captureClient));
    if (FAILED(hr) || !captureClient) {
        std::fprintf(stderr, "ERR: GetService IAudioCaptureClient failed: 0x%08lx\n", hr);
        CoTaskMemFree(mixFmt);
        audioClient->Release();
        dev->Release();
        return 6;
    }

    // Open a silent render keepalive stream on the same render endpoint so WASAPI
    // maintains an uninterrupted hardware sample clock even during silence.
    IAudioClient* silentClient = nullptr;
    IAudioRenderClient* silentRender = nullptr;
    UINT32 silentBufFrames = 0;
    if (isLoopback) {
        if (SUCCEEDED(dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&silentClient))) && silentClient) {
            if (SUCCEEDED(silentClient->Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 400000, 0, mixFmt, nullptr))) {
                silentClient->GetBufferSize(&silentBufFrames);
                if (SUCCEEDED(silentClient->GetService(__uuidof(IAudioRenderClient), reinterpret_cast<void**>(&silentRender))) && silentRender) {
                    BYTE* pSil = nullptr;
                    if (silentBufFrames > 0 && SUCCEEDED(silentRender->GetBuffer(silentBufFrames, &pSil))) {
                        silentRender->ReleaseBuffer(silentBufFrames, AUDCLNT_BUFFERFLAGS_SILENT);
                    }
                    silentClient->Start();
                } else {
                    silentClient->Release();
                    silentClient = nullptr;
                }
            } else {
                silentClient->Release();
                silentClient = nullptr;
            }
        }
    }

    DWORD taskIndex = 0;
    HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &taskIndex);

    hr = audioClient->Start();
    if (FAILED(hr)) {
        std::fprintf(stderr, "ERR: Start failed: 0x%08lx\n", hr);
        if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
        if (silentClient) { silentClient->Stop(); if (silentRender) silentRender->Release(); silentClient->Release(); }
        captureClient->Release();
        CoTaskMemFree(mixFmt);
        audioClient->Release();
        dev->Release();
        return 7;
    }

    StereoResampler resampler(mixFmt->nSamplesPerSec, outRate, outChannels);
    std::vector<float> stereoFloat;
    std::vector<int16_t> outPcm;

    // Emit fixed 5ms chunks cleanly (e.g. 240 frames @ 48kHz)
    const size_t emitFrames = (outRate * 5) / 1000;
    const size_t emitSamples = emitFrames * outChannels;

    LARGE_INTEGER qpcFreq, qpcLastAudio;
    QueryPerformanceFrequency(&qpcFreq);
    QueryPerformanceCounter(&qpcLastAudio);

    // Preallocate a 5ms silence chunk for loopback idle pacing
    std::vector<int16_t> silenceChunk(emitSamples, 0);
    timeBeginPeriod(1);

    bool running = true;
    while (running) {
        if (silentClient && silentRender && silentBufFrames > 0) {
            UINT32 silPad = 0;
            if (SUCCEEDED(silentClient->GetCurrentPadding(&silPad)) && silentBufFrames > silPad) {
                UINT32 need = silentBufFrames - silPad;
                BYTE* pSil = nullptr;
                if (SUCCEEDED(silentRender->GetBuffer(need, &pSil))) {
                    silentRender->ReleaseBuffer(need, AUDCLNT_BUFFERFLAGS_SILENT);
                }
            }
        }

        UINT32 packetLength = 0;
        hr = captureClient->GetNextPacketSize(&packetLength);
        if (FAILED(hr)) {
            if (hr == AUDCLNT_E_DEVICE_INVALIDATED) {
                std::fprintf(stderr, "EVENT: DEVICE_INVALIDATED\n");
            } else {
                std::fprintf(stderr, "ERR: GetNextPacketSize failed: 0x%08lx\n", hr);
            }
            break;
        }

        bool gotData = false;
        while (packetLength > 0) {
            BYTE* pData = nullptr;
            UINT32 numFrames = 0;
            DWORD pktFlags = 0;
            hr = captureClient->GetBuffer(&pData, &numFrames, &pktFlags, nullptr, nullptr);
            if (FAILED(hr)) {
                if (hr == AUDCLNT_E_DEVICE_INVALIDATED) {
                    std::fprintf(stderr, "EVENT: DEVICE_INVALIDATED\n");
                }
                running = false;
                break;
            }
            if (numFrames > 0) {
                gotData = true;
                bool isSilent = (pktFlags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
                ConvertInputToStereoFloat(pData, numFrames, mixFmt, isSilent, stereoFloat);
                resampler.Process(stereoFloat.data(), numFrames, outPcm);
            }
            captureClient->ReleaseBuffer(numFrames);

            hr = captureClient->GetNextPacketSize(&packetLength);
            if (FAILED(hr)) {
                running = false;
                break;
            }
        }

        if (!running) break;

        if (gotData) {
            QueryPerformanceCounter(&qpcLastAudio);
            size_t offset = 0;
            while (outPcm.size() - offset >= emitSamples) {
                if (!WriteAllStdout(outPcm.data() + offset, emitSamples * sizeof(int16_t))) {
                    running = false;
                    break;
                }
                offset += emitSamples;
            }
            if (offset > 0) {
                outPcm.erase(outPcm.begin(), outPcm.begin() + offset);
            }
        } else {
            // Safety fallback only if device stops waking for >45ms (e.g. disconnected virtual driver)
            if (isLoopback) {
                LARGE_INTEGER now;
                QueryPerformanceCounter(&now);
                double elapsedMs = static_cast<double>(now.QuadPart - qpcLastAudio.QuadPart) * 1000.0 / static_cast<double>(qpcFreq.QuadPart);
                if (elapsedMs >= 45.0) {
                    if (!outPcm.empty()) {
                        while (outPcm.size() < emitSamples) outPcm.push_back(0);
                        if (!WriteAllStdout(outPcm.data(), emitSamples * sizeof(int16_t))) {
                            running = false;
                            break;
                        }
                        outPcm.clear();
                    } else {
                        if (!WriteAllStdout(silenceChunk.data(), emitSamples * sizeof(int16_t))) {
                            running = false;
                            break;
                        }
                    }
                    qpcLastAudio.QuadPart += static_cast<LONGLONG>((5.0 / 1000.0) * qpcFreq.QuadPart);
                    if (elapsedMs > 80.0) qpcLastAudio = now;
                }
            }
            Sleep(1);
        }
    }

    timeEndPeriod(1);
    audioClient->Stop();
    if (silentClient) {
        silentClient->Stop();
        if (silentRender) silentRender->Release();
        silentClient->Release();
    }
    if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
    captureClient->Release();
    CoTaskMemFree(mixFmt);
    audioClient->Release();
    dev->Release();
    return 0;
}

static bool ReadExactStdin(void* buf, size_t bytes) {
    uint8_t* p = static_cast<uint8_t*>(buf);
    size_t got = 0;
    while (got < bytes) {
        size_t r = std::fread(p + got, 1, bytes - got, stdin);
        if (r == 0) return false;
        got += r;
    }
    return true;
}

static void WriteStereoFloatToRenderBuffer(const float* inStereo, UINT32 numFrames, BYTE* outData, const WAVEFORMATEX* wf) {
    const UINT32 ch = wf->nChannels;
    const bool isFloat = IsFloatFormat(wf);
    const bool isPcm = IsPcmFormat(wf);
    const UINT16 bps = wf->wBitsPerSample;

    for (UINT32 f = 0; f < numFrames; ++f) {
        float l = ClampFloat(inStereo[f * 2]);
        float r = ClampFloat(inStereo[f * 2 + 1]);
        uint8_t* dst = outData + static_cast<size_t>(f) * wf->nBlockAlign;
        if (isFloat && bps == 32) {
            float* fp = reinterpret_cast<float*>(dst);
            if (ch >= 1) fp[0] = l;
            if (ch >= 2) fp[1] = r;
            for (UINT32 c = 2; c < ch; ++c) fp[c] = 0.0f;
        } else if (isPcm && bps == 16) {
            int16_t* ip = reinterpret_cast<int16_t*>(dst);
            if (ch >= 1) ip[0] = FloatToInt16(l);
            if (ch >= 2) ip[1] = FloatToInt16(r);
            for (UINT32 c = 2; c < ch; ++c) ip[c] = 0;
        } else if (isPcm && bps == 32) {
            int32_t* ip = reinterpret_cast<int32_t*>(dst);
            if (ch >= 1) ip[0] = static_cast<int32_t>(l * 2147483647.0f);
            if (ch >= 2) ip[1] = static_cast<int32_t>(r * 2147483647.0f);
            for (UINT32 c = 2; c < ch; ++c) ip[c] = 0;
        } else if (isPcm && bps == 24) {
            for (UINT32 c = 0; c < ch; ++c) {
                float v = (c == 0) ? l : (c == 1 ? r : 0.0f);
                int32_t iv = static_cast<int32_t>(v * 8388607.0f);
                dst[c * 3 + 0] = static_cast<uint8_t>(iv & 0xff);
                dst[c * 3 + 1] = static_cast<uint8_t>((iv >> 8) & 0xff);
                dst[c * 3 + 2] = static_cast<uint8_t>((iv >> 16) & 0xff);
            }
        }
    }
}

static int CmdPlay(IMMDeviceEnumerator* enumerator, const std::string& deviceId, uint32_t inRate, uint32_t inChannels) {
    _setmode(_fileno(stdin), _O_BINARY);

    IMMDevice* dev = ResolveDevice(enumerator, eRender, deviceId);
    if (!dev) {
        std::fprintf(stderr, "ERR: Could not open render endpoint.\n");
        return 2;
    }

    std::string devName = GetDeviceNameUtf8(dev);
    std::fprintf(stderr, "INFO: Playing to: %s\n", devName.c_str());

    IAudioClient* audioClient = nullptr;
    HRESULT hr = dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&audioClient));
    if (FAILED(hr) || !audioClient) {
        std::fprintf(stderr, "ERR: Activate IAudioClient failed: 0x%08lx\n", hr);
        dev->Release();
        return 3;
    }

    WAVEFORMATEX* mixFmt = nullptr;
    hr = audioClient->GetMixFormat(&mixFmt);
    if (FAILED(hr) || !mixFmt) {
        std::fprintf(stderr, "ERR: GetMixFormat failed: 0x%08lx\n", hr);
        audioClient->Release();
        dev->Release();
        return 4;
    }

    REFERENCE_TIME bufferDuration = 120000; // Request 12 ms shared-mode playback
    hr = audioClient->Initialize(AUDCLNT_SHAREMODE_SHARED, 0, bufferDuration, 0, mixFmt, nullptr);
    if (FAILED(hr)) {
        std::fprintf(stderr, "ERR: IAudioClient::Initialize failed: 0x%08lx\n", hr);
        CoTaskMemFree(mixFmt);
        audioClient->Release();
        dev->Release();
        return 5;
    }

    UINT32 bufferFrameCount = 0;
    audioClient->GetBufferSize(&bufferFrameCount);

    IAudioRenderClient* renderClient = nullptr;
    hr = audioClient->GetService(__uuidof(IAudioRenderClient), reinterpret_cast<void**>(&renderClient));
    if (FAILED(hr) || !renderClient) {
        std::fprintf(stderr, "ERR: GetService IAudioRenderClient failed: 0x%08lx\n", hr);
        CoTaskMemFree(mixFmt);
        audioClient->Release();
        dev->Release();
        return 6;
    }

    hr = audioClient->Start();
    if (FAILED(hr)) {
        std::fprintf(stderr, "ERR: Start failed: 0x%08lx\n", hr);
        renderClient->Release();
        CoTaskMemFree(mixFmt);
        audioClient->Release();
        dev->Release();
        return 7;
    }

    // Read 5ms chunks from stdin and linearly resample to mixFmt->nSamplesPerSec
    const size_t inFramesPerChunk = (inRate * 5) / 1000;
    std::vector<int16_t> inBuf(inFramesPerChunk * inChannels);
    std::vector<float> renderFloat;

    double pos = 0.0;
    float prevL = 0.0f;
    float prevR = 0.0f;
    const double step = static_cast<double>(inRate) / static_cast<double>(mixFmt->nSamplesPerSec);
    timeBeginPeriod(1);

    DWORD taskIndex = 0;
    HANDLE audioTask = AvSetMmThreadCharacteristicsW(L"Audio", &taskIndex);
    renderFloat.reserve((mixFmt->nSamplesPerSec / 100 + 16) * 2);
    while (ReadExactStdin(inBuf.data(), inBuf.size() * sizeof(int16_t))) {
        // Convert inBuf -> stereo float and resample into renderFloat
        renderFloat.clear();
        if (inRate == mixFmt->nSamplesPerSec) {
            renderFloat.reserve(inFramesPerChunk * 2);
            for (size_t i = 0; i < inFramesPerChunk; ++i) {
                float l = inBuf[i * inChannels] / 32768.0f;
                float r = (inChannels >= 2) ? (inBuf[i * inChannels + 1] / 32768.0f) : l;
                renderFloat.push_back(l);
                renderFloat.push_back(r);
            }
        } else {
            std::vector<float> tmp((inFramesPerChunk + 1) * 2);
            tmp[0] = prevL;
            tmp[1] = prevR;
            for (size_t i = 0; i < inFramesPerChunk; ++i) {
                float l = inBuf[i * inChannels] / 32768.0f;
                float r = (inChannels >= 2) ? (inBuf[i * inChannels + 1] / 32768.0f) : l;
                tmp[(i + 1) * 2] = l;
                tmp[(i + 1) * 2 + 1] = r;
            }
            while (pos <= static_cast<double>(inFramesPerChunk - 1)) {
                double idxD = pos + 1.0;
                if (idxD < 0.0) idxD = 0.0;
                size_t i0 = static_cast<size_t>(idxD);
                size_t i1 = std::min(i0 + 1, inFramesPerChunk);
                double frac = idxD - static_cast<double>(i0);
                renderFloat.push_back(static_cast<float>(tmp[i0 * 2] * (1.0 - frac) + tmp[i1 * 2] * frac));
                renderFloat.push_back(static_cast<float>(tmp[i0 * 2 + 1] * (1.0 - frac) + tmp[i1 * 2 + 1] * frac));
                pos += step;
            }
            pos -= static_cast<double>(inFramesPerChunk);
            prevL = tmp[inFramesPerChunk * 2];
            prevR = tmp[inFramesPerChunk * 2 + 1];
        }

        size_t framesToWrite = renderFloat.size() / 2;
        size_t offset = 0;
        while (offset < framesToWrite) {
            UINT32 padding = 0;
            hr = audioClient->GetCurrentPadding(&padding);
            if (FAILED(hr)) break;
            UINT32 available = (bufferFrameCount > padding) ? (bufferFrameCount - padding) : 0;
            if (available == 0) {
                Sleep(1);
                continue;
            }
            UINT32 chunk = static_cast<UINT32>(std::min<size_t>(available, framesToWrite - offset));
            BYTE* outData = nullptr;
            hr = renderClient->GetBuffer(chunk, &outData);
            if (FAILED(hr) || !outData) break;
            WriteStereoFloatToRenderBuffer(renderFloat.data() + offset * 2, chunk, outData, mixFmt);
            renderClient->ReleaseBuffer(chunk, 0);
            offset += chunk;
        }
        if (FAILED(hr)) break;
    }

    if(audioTask) AvRevertMmThreadCharacteristics(audioTask);
    timeEndPeriod(1);
    audioClient->Stop();
    renderClient->Release();
    CoTaskMemFree(mixFmt);
    audioClient->Release();
    dev->Release();
    return 0;
}

int main(int argc, char** argv) {
    bool listDevices = false;
    bool capture = false;
    bool play = false;
    bool isLoopback = true;
    std::string deviceId = "default";
    uint32_t rate = 48000;
    uint32_t channels = 2;

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--list-devices") listDevices = true;
        else if (arg == "--capture") capture = true;
        else if (arg == "--play") play = true;
        else if (arg == "--mode" && i + 1 < argc) {
            std::string m = argv[++i];
            isLoopback = (m != "mic");
        } else if (arg == "--device" && i + 1 < argc) {
            deviceId = argv[++i];
        } else if (arg == "--rate" && i + 1 < argc) {
            rate = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
            if (rate < 8000 || rate > 192000) rate = 48000;
        } else if (arg == "--channels" && i + 1 < argc) {
            channels = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
            if (channels != 1 && channels != 2) channels = 2;
        }
    }

    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        std::fprintf(stderr, "ERR: CoInitializeEx failed: 0x%08lx\n", hr);
        return 1;
    }

    IMMDeviceEnumerator* enumerator = nullptr;
    hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                          __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&enumerator));
    if (FAILED(hr) || !enumerator) {
        std::fprintf(stderr, "ERR: CoCreateInstance MMDeviceEnumerator failed: 0x%08lx\n", hr);
        CoUninitialize();
        return 1;
    }

    int rc = 0;
    if (listDevices) {
        rc = CmdListDevices(enumerator);
    } else if (capture) {
        rc = CmdCapture(enumerator, isLoopback, deviceId, rate, channels);
    } else if (play) {
        rc = CmdPlay(enumerator, deviceId, rate, channels);
    } else {
        std::fprintf(stderr, "Usage: wasapi_engine [--list-devices | --capture | --play]\n");
        rc = 1;
    }

    enumerator->Release();
    CoUninitialize();
    return rc;
}
