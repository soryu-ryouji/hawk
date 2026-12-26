// 独立进程隔离系统解码器。标准输出为一行元数据和按行排列的 BGRA 像素。
#define NOMINMAX
#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mferror.h>
#include <mfreadwrite.h>
#include <propvarutil.h>
#include <wrl/client.h>
#include <algorithm>
#include <cstdio>
#include <fcntl.h>
#include <io.h>

using Microsoft::WRL::ComPtr;

static void check(HRESULT hr) {
    if (FAILED(hr)) throw hr;
}

static const char* codec(IMFMediaType* type) {
    GUID sub{};
    check(type->GetGUID(MF_MT_SUBTYPE, &sub));
    if (sub == MFVideoFormat_H264) return "h264";
    if (sub == MFVideoFormat_HEVC) return "hevc";
    if (sub == MFVideoFormat_VP90) return "vp9";
    if (sub == MFVideoFormat_VP80) return "vp8";
    if (sub == MFVideoFormat_AV1) return "av1";
    if (sub == MFVideoFormat_MJPG) return "mjpeg";
    if (sub == MFVideoFormat_MPEG2) return "mpeg2video";
    if (sub == MFVideoFormat_MP4V) return "mpeg4";
    if (sub == MFVideoFormat_WMV1) return "wmv1";
    if (sub == MFVideoFormat_WMV2) return "wmv2";
    if (sub == MFVideoFormat_WMV3) return "wmv3";
    if (sub == MFAudioFormat_AAC) return "aac";
    if (sub == MFAudioFormat_MP3) return "mp3";
    if (sub == MFAudioFormat_Opus) return "opus";
    if (sub == MFAudioFormat_FLAC) return "flac";
    if (sub == MFAudioFormat_Dolby_AC3) return "ac3";
    if (sub == MFAudioFormat_Dolby_DDPlus) return "eac3";
    if (sub == MFAudioFormat_WMAudioV8) return "wmav2";
    if (sub == MFAudioFormat_WMAudioV9) return "wmapro";
    return "";
}

static void extract(const wchar_t* path) {
    constexpr DWORD video = static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM);
    ComPtr<IMFAttributes> settings;
    check(MFCreateAttributes(&settings, 1));
    check(settings->SetUINT32(MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, TRUE));
    ComPtr<IMFSourceReader> reader;
    check(MFCreateSourceReaderFromURL(path, settings.Get(), &reader));

    ComPtr<IMFMediaType> source, audio;
    check(reader->GetNativeMediaType(video, 0, &source));
    reader->GetNativeMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM), 0, &audio);
    UINT32 width, height;
    check(MFGetAttributeSize(source.Get(), MF_MT_FRAME_SIZE, &width, &height));
    if (!width || !height || width > 65535 || height > 65535) throw MF_E_INVALIDMEDIATYPE;
    // 系统视频处理器按旋转元数据输出，目标尺寸也必须使用显示方向。
    const auto rotation = MFGetAttributeUINT32(source.Get(), MF_MT_VIDEO_ROTATION, 0);
    if (rotation == 90 || rotation == 270) std::swap(width, height);
    PROPVARIANT duration{};
    reader->GetPresentationAttribute(static_cast<DWORD>(MF_SOURCE_READER_MEDIASOURCE), MF_PD_DURATION, &duration);
    const auto ms = PropVariantToUInt64WithDefault(duration, 0) / 10000;
    PropVariantClear(&duration);

    // 只解码视频。由系统完成缩放和颜色转换，限制每帧传回的像素数。
    check(reader->SetStreamSelection(static_cast<DWORD>(MF_SOURCE_READER_ALL_STREAMS), FALSE));
    check(reader->SetStreamSelection(video, TRUE));
    ComPtr<IMFMediaType> target;
    check(MFCreateMediaType(&target));
    check(target->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video));
    check(target->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32));
    const auto scale = std::max({width, height, 1024u});
    const auto w = std::max(1u, (width * 1024 + scale / 2) / scale);
    const auto h = std::max(1u, (height * 1024 + scale / 2) / scale);
    check(MFSetAttributeSize(target.Get(), MF_MT_FRAME_SIZE, w, h));
    check(reader->SetCurrentMediaType(video, nullptr, target.Get()));
    const LONGLONG position = ms > 1000 ? 10000000 : 0;
    if (position) {
        PROPVARIANT seek{};
        check(InitPropVariantFromInt64(position, &seek));
        // 不支持定位的流从头解码。支持定位时也可能只到前一个关键帧。
        reader->SetCurrentPosition(GUID_NULL, seek);
    }
    ComPtr<IMFSample> frame;
    for (;;) {
        DWORD flags = 0;
        LONGLONG timestamp = 0;
        ComPtr<IMFSample> sample;
        check(reader->ReadSample(video, 0, nullptr, &flags, &timestamp, &sample));
        if (flags & MF_SOURCE_READERF_ERROR) throw E_FAIL;
        if (sample) {
            frame = sample;
            if (timestamp >= position) break;
        }
        if (flags & MF_SOURCE_READERF_ENDOFSTREAM) break;
    }
    if (!frame) throw MF_E_END_OF_STREAM;
    ComPtr<IMFMediaType> actual;
    check(reader->GetCurrentMediaType(video, &actual));
    GUID subtype{};
    check(actual->GetGUID(MF_MT_SUBTYPE, &subtype));
    UINT32 outW, outH;
    check(MFGetAttributeSize(actual.Get(), MF_MT_FRAME_SIZE, &outW, &outH));
    if (subtype != MFVideoFormat_RGB32 || outW != w || outH != h) throw MF_E_INVALIDMEDIATYPE;
    ComPtr<IMFMediaBuffer> buffer;
    check(frame->ConvertToContiguousBuffer(&buffer));
    ComPtr<IMF2DBuffer> pixels;
    check(buffer.As(&pixels));
    DWORD length;
    check(pixels->GetContiguousLength(&length));
    if (length != 4 * w * h) throw MF_E_INVALIDMEDIATYPE;
    std::printf(R"({"DurationMS":%llu,"VideoCodec":"%s","AudioCodec":"%s","HasAudio":%s,"Width":%u,"Height":%u,"FrameWidth":%u,"FrameHeight":%u})" "\n",
        ms, codec(source.Get()), audio ? codec(audio.Get()) : "", audio ? "true" : "false", width, height, w, h);
    BYTE* top;
    LONG pitch;
    check(pixels->Lock2D(&top, &pitch));
    UINT32 y = 0;
    for (; y < h; ++y)
        if (std::fwrite(top + static_cast<LONG_PTR>(y) * pitch, 4, w, stdout) != w) break;
    check(pixels->Unlock2D());
    if (y != h) throw E_FAIL;
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 2) return 2;
    _setmode(_fileno(stdout), _O_BINARY);
    try {
        check(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
        check(MFStartup(MF_VERSION));
        extract(argv[1]);
        MFShutdown();
        CoUninitialize();
        return 0;
    } catch (HRESULT hr) {
        std::fprintf(stderr, "Media Foundation 0x%08lx\n", hr);
        return 1;
    }
}
