#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <audiopolicy.h>
#include <wrl/client.h>
#ifdef _MSC_VER
#include <UIAutomation.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Media.Control.h>
#endif
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cwchar>
#include <map>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
#include "pcm.h"

using namespace Microsoft::WRL;

namespace {
void check(HRESULT result, const char* operation) {
    if (FAILED(result)) {
        std::fprintf(stderr, "%s failed (0x%08lx)\n", operation, static_cast<unsigned long>(result));
        throw "Windows audio error";
    }
}

struct Handle {
    HANDLE value;
    explicit Handle(HANDLE handle) : value(handle) {
        if (!value || value == INVALID_HANDLE_VALUE) throw "Cannot open Windows handle";
    }
    Handle(const Handle&) = delete;
    ~Handle() { CloseHandle(value); }
};

struct Process {
    DWORD parent;
    std::wstring name;
};
using Processes = std::map<DWORD, Process>;

Processes processes() {
    Handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (!Process32FirstW(snapshot.value, &entry)) throw "Cannot enumerate processes";
    Processes result;
    do {
        result.emplace(entry.th32ProcessID, Process{entry.th32ParentProcessID, entry.szExeFile});
    } while (Process32NextW(snapshot.value, &entry));
    if (GetLastError() != ERROR_NO_MORE_FILES) throw "Incomplete process list";
    return result;
}

bool includes(const Processes& tree, DWORD root, DWORD pid) {
    for (size_t depth = 0; pid && depth < tree.size(); ++depth) {
        if (pid == root) return true;
        auto found = tree.find(pid);
        if (found == tree.end()) break;
        pid = found->second.parent;
    }
    return false;
}

std::string jsonString(const std::wstring& text) {
    int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(),
        static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    if (!length) throw "Invalid process name";
    std::string utf8(length, '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(),
        static_cast<int>(text.size()), utf8.data(), length, nullptr, nullptr);
    std::string result = "\"";
    for (char c : utf8) {
        if (c == '"' || c == '\\') result += '\\';
        result += c;
    }
    return result + '"';
}

void list() {
    const auto tree = processes();
    ComPtr<IMMDeviceEnumerator> devices;
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices)),
          "Create device enumerator");
    ComPtr<IMMDeviceCollection> outputs;
    check(devices->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &outputs), "List outputs");
    UINT count = 0;
    check(outputs->GetCount(&count), "Count outputs");
    std::map<DWORD, std::wstring> apps;
    for (UINT i = 0; i < count; ++i) {
        ComPtr<IMMDevice> device;
        ComPtr<IAudioSessionManager2> manager;
        ComPtr<IAudioSessionEnumerator> sessions;
        check(outputs->Item(i, &device), "Get output");
        check(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr,
                               reinterpret_cast<void**>(manager.GetAddressOf())), "Get session manager");
        check(manager->GetSessionEnumerator(&sessions), "List sessions");
        int total = 0;
        check(sessions->GetCount(&total), "Count sessions");
        for (int j = 0; j < total; ++j) {
            ComPtr<IAudioSessionControl> control;
            ComPtr<IAudioSessionControl2> session;
            AudioSessionState state;
            DWORD pid = 0;
            if (FAILED(sessions->GetSession(j, &control)) ||
                FAILED(control->GetState(&state)) || state != AudioSessionStateActive ||
                FAILED(control.As(&session)) || session->GetProcessId(&pid) != S_OK || !pid) continue;
            auto current = tree.find(pid);
            if (current == tree.end()) continue;
            // Group browser audio workers under their matching application process.
            for (size_t depth = 0; depth < tree.size(); ++depth) {
                auto parent = tree.find(current->second.parent);
                if (parent == tree.end() || parent->second.name != current->second.name) break;
                current = parent;
            }
            apps[current->first] = current->second.name;
        }
    }
    std::string result = "[";
    for (const auto& [id, label] : apps) {
        if (result.size() > 1) result += ',';
        result += "{\"id\":\"" + std::to_string(id) + "\",\"label\":" + jsonString(label) + "}";
    }
    std::puts((result + "]").c_str());
}

class Activation final : public IActivateAudioInterfaceCompletionHandler, public IAgileObject {
    LONG references = 1;
public:
    Handle ready{CreateEventW(nullptr, FALSE, FALSE, nullptr)};
    HRESULT result = E_PENDING;
    ComPtr<IAudioClient> client;

    STDMETHODIMP QueryInterface(REFIID id, void** object) override {
        if (!object) return E_POINTER;
        if (id == __uuidof(IUnknown) || id == __uuidof(IActivateAudioInterfaceCompletionHandler))
            *object = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
        else if (id == __uuidof(IAgileObject))
            *object = static_cast<IAgileObject*>(this);
        else {
            *object = nullptr;
            return E_NOINTERFACE;
        }
        AddRef();
        return S_OK;
    }

    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&references); }
    STDMETHODIMP_(ULONG) Release() override {
        const auto count = InterlockedDecrement(&references);
        if (!count) delete this;
        return count;
    }

    STDMETHODIMP ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
        ComPtr<IUnknown> object;
        HRESULT status = operation->GetActivateResult(&result, &object);
        if (FAILED(status)) result = status;
        if (SUCCEEDED(result)) result = object.As(&client);
        SetEvent(ready.value);
        return S_OK;
    }
};

ComPtr<IAudioClient> activate(DWORD pid, bool system) {
#ifdef ROOMTONE_TEST_ENDPOINT
    // Older Windows builds lack process loopback. This separate test binary
    // requires muted clients because endpoint capture includes every process.
    if (!system) throw "Expected system capture";
    ComPtr<IMMDeviceEnumerator> devices;
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices)),
          "Create device enumerator");
    ComPtr<IMMDevice> output;
    check(devices->GetDefaultAudioEndpoint(eRender, eConsole, &output), "Open default output");
    ComPtr<IAudioClient> client;
    check(output->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                           reinterpret_cast<void**>(client.GetAddressOf())), "Open output loopback");
    return client;
#else
    AUDIOCLIENT_ACTIVATION_PARAMS params{};
    params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.TargetProcessId = pid;
    params.ProcessLoopbackParams.ProcessLoopbackMode = system
        ? PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
        : PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    PROPVARIANT blob{};
    blob.vt = VT_BLOB;
    blob.blob.cbSize = sizeof(params);
    blob.blob.pBlobData = reinterpret_cast<BYTE*>(&params);
    ComPtr<Activation> callback;
    callback.Attach(new Activation());
    ComPtr<IActivateAudioInterfaceAsyncOperation> operation;
    check(ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient),
                                      &blob, callback.Get(), &operation), "Activate process loopback");
    if (WaitForSingleObject(callback->ready.value, 5000) != WAIT_OBJECT_0)
        throw "Audio activation failed";
    check(callback->result, "Open process audio");
    return callback->client;
#endif
}

bool inputOpen() {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    if (GetFileType(input) != FILE_TYPE_PIPE) return true;
    return PeekNamedPipe(input, nullptr, 0, nullptr, nullptr, nullptr) != FALSE;
}

void transfer(IAudioCaptureClient* capture, std::vector<float>& samples) {
    UINT32 frames = 0;
    check(capture->GetNextPacketSize(&frames), "Read packet size");
    while (frames && inputOpen()) {
        BYTE* data = nullptr;
        DWORD flags = 0;
        check(capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr), "Read samples");
        const auto count = static_cast<std::size_t>(frames) * 2;
        const bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
        if (count > samples.size() || (!data && !silent)) {
            capture->ReleaseBuffer(frames);
            throw "Unexpected audio packet size";
        }
        convertPacket(reinterpret_cast<const std::int16_t*>(data), samples.data(), count, silent);
        check(capture->ReleaseBuffer(frames), "Release packet");
        DWORD bytes = static_cast<DWORD>(count * sizeof(float));
        DWORD written = 0;
        if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), samples.data(), bytes, &written, nullptr)
            || written != bytes) throw "Audio output closed";
        check(capture->GetNextPacketSize(&frames), "Read packet size");
    }
}

void capture(DWORD pid, DWORD root, bool system) {
    const auto tree = processes();
    if (!includes(tree, root, GetCurrentProcessId())) throw "Invalid call process";
    if (!system && (includes(tree, root, pid) || includes(tree, pid, root)))
        throw "Cannot capture the call";
    Handle target(OpenProcess(SYNCHRONIZE, FALSE, pid));
    Handle event(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    auto client = activate(pid, system);
    WAVEFORMATEX format{WAVE_FORMAT_PCM, 2, 48000, 192000, 4, 16, 0};
    check(client->Initialize(AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK |
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        0, 0, &format, nullptr), "Initialize process loopback");
    check(client->SetEventHandle(event.value), "Set audio event");
    ComPtr<IAudioCaptureClient> stream;
    check(client->GetService(IID_PPV_ARGS(&stream)), "Create capture stream");
    UINT32 capacity = 0;
    check(client->GetBufferSize(&capacity), "Read buffer size");
    std::vector<float> samples(capacity * 2);
    check(client->Start(), "Start capture");
    struct Stop {
        IAudioClient* client;
        ~Stop() { client->Stop(); }
    } stop{client.Get()};
    HANDLE events[]{target.value, event.value};
    while (inputOpen()) {
        DWORD result = WaitForMultipleObjects(2, events, FALSE, 100);
        if (result == WAIT_OBJECT_0) throw "Selected process stopped";
        if (result == WAIT_OBJECT_0 + 1) transfer(stream.Get(), samples);
        else if (result != WAIT_TIMEOUT) throw "Audio event failed";
    }
}

DWORD processId(const std::string& value) {
    if (value.empty() || value.find_first_not_of("0123456789") != std::string::npos)
        throw "Invalid process ID";
    auto pid = std::strtoull(value.c_str(), nullptr, 10);
    if (!pid || pid > MAXDWORD) throw "Invalid process ID";
    return static_cast<DWORD>(pid);
}

#ifdef _MSC_VER
bool focusedChrome(HWND window) {
    if (GetForegroundWindow() != window || !IsWindowVisible(window) || IsIconic(window)) return false;
    DWORD pid = 0;
    const DWORD thread = GetWindowThreadProcessId(window, &pid);
    GUITHREADINFO info{};
    info.cbSize = sizeof(info);
    if (!thread || !GetGUIThreadInfo(thread, &info) || !info.hwndFocus ||
        GetAncestor(info.hwndFocus, GA_ROOT) != window ||
        (info.flags & (GUI_INMENUMODE | GUI_INMOVESIZE | GUI_POPUPMENUMODE | GUI_SYSTEMMENUMODE))) return false;
    Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
    wchar_t image[MAX_PATH]{};
    DWORD length = MAX_PATH;
    if (!QueryFullProcessImageNameW(process.value, 0, image, &length)) return false;
    const auto name = std::wcsrchr(image, L'\\');
    return name && _wcsicmp(name + 1, L"chrome.exe") == 0;
}

bool playerMarker(IUIAutomationElement* element) {
    // Chromium exposes HTML video as a UIA group. Its DOM id and CSS
    // classes distinguish the player from ordinary page groups.
    BSTR raw = nullptr;
    if (FAILED(element->get_CurrentAutomationId(&raw))) return false;
    const std::unique_ptr<OLECHAR, decltype(&SysFreeString)> id(raw, SysFreeString);
    if (id && std::wstring_view(id.get()) == L"movie_player") return true;
    raw = nullptr;
    if (FAILED(element->get_CurrentClassName(&raw))) return false;
    const std::unique_ptr<OLECHAR, decltype(&SysFreeString)> classes(raw, SysFreeString);
    std::wstring_view names = classes ? classes.get() : L"";
    while (!names.empty()) {
        const auto end = names.find(L' ');
        const auto name = names.substr(0, end);
        if (name == L"html5-video-player" || name == L"html5-main-video" ||
            name == L"video-js" || name == L"vjs-tech" || name == L"jwplayer" ||
            name == L"jw-video" || name == L"playerjs" || name == L"plyr__video-wrapper") return true;
        if (end == std::wstring_view::npos) break;
        names.remove_prefix(end + 1);
    }
    return false;
}

bool playbackButton(IUIAutomationElement* element) {
    BSTR raw = nullptr;
    if (FAILED(element->get_CurrentName(&raw)) || !raw) return false;
    const std::unique_ptr<OLECHAR, decltype(&SysFreeString)> label(raw, SysFreeString);
    const std::wstring_view name(label.get());
    return name == L"Play" || name == L"Pause" || name == L"Play (k)" || name == L"Pause (k)";
}

bool focusedPlayer(HWND window) {
    ComPtr<IUIAutomation> automation;
    if (FAILED(CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER,
                                IID_PPV_ARGS(&automation)))) return false;
    ComPtr<IUIAutomationElement> focus, root;
    ComPtr<IUIAutomationTreeWalker> walker;
    if (FAILED(automation->GetFocusedElement(&focus)) || !focus ||
        FAILED(automation->ElementFromHandle(window, &root)) || !root ||
        FAILED(automation->get_RawViewWalker(&walker)) || !walker) return false;
    BOOL focused = FALSE;
    if (FAILED(focus->get_CurrentHasKeyboardFocus(&focused)) || !focused) return false;
    bool player = false;
    auto node = focus;
    for (int depth = 0; node && depth < 32; ++depth) {
        BOOL same = FALSE;
        if (FAILED(automation->CompareElements(root.Get(), node.Get(), &same))) return false;
        if (same) {
            // Recheck the focused element after walking the tree. A tab or
            // control may have changed while Chrome serviced UIA requests.
            ComPtr<IUIAutomationElement> current;
            return player && SUCCEEDED(automation->GetFocusedElement(&current)) && current &&
                SUCCEEDED(automation->CompareElements(focus.Get(), current.Get(), &same)) && same;
        }
        CONTROLTYPEID type = 0;
        BOOL offscreen = FALSE, enabled = FALSE;
        if (FAILED(node->get_CurrentControlType(&type)) || FAILED(node->get_CurrentIsOffscreen(&offscreen)) ||
            FAILED(node->get_CurrentIsEnabled(&enabled)) || offscreen || !enabled ||
            type == UIA_EditControlTypeId || type == UIA_SliderControlTypeId ||
            type == UIA_ComboBoxControlTypeId || type == UIA_MenuControlTypeId ||
            type == UIA_MenuItemControlTypeId || type == UIA_ListControlTypeId ||
            type == UIA_ListItemControlTypeId || type == UIA_ToolBarControlTypeId) return false;
        if (depth == 0 && type == UIA_ButtonControlTypeId && !playbackButton(node.Get())) return false;
        if (depth == 0 && type != UIA_ButtonControlTypeId && type != UIA_GroupControlTypeId &&
            type != UIA_PaneControlTypeId && type != UIA_CustomControlTypeId) return false;
        if (!player && (type == UIA_GroupControlTypeId || type == UIA_PaneControlTypeId ||
                        type == UIA_CustomControlTypeId)) player = playerMarker(node.Get());
        ComPtr<IUIAutomationElement> parent;
        if (FAILED(walker->GetParentElement(node.Get(), &parent))) return false;
        node = std::move(parent);
    }
    return false;
}

bool seek(const std::string& direction, const std::string& id) {
    if (direction != "backward" && direction != "forward") throw "Invalid seek direction";
    if (id.empty() || id.find_first_not_of("0123456789") != std::string::npos) throw "Invalid window ID";
    const auto value = std::strtoull(id.c_str(), nullptr, 10);
    if (!value || value > MAXDWORD) throw "Invalid window ID";
    const auto window = reinterpret_cast<HWND>(static_cast<UINT_PTR>(value));
    if (!focusedChrome(window) || !focusedPlayer(window)) return false;
    for (int key : {VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN, VK_LEFT, VK_RIGHT}) {
        if (GetAsyncKeyState(key) & 0x8000) return false;
    }
    INPUT keys[2]{};
    keys[0].type = INPUT_KEYBOARD;
    keys[0].ki.wVk = direction == "backward" ? VK_LEFT : VK_RIGHT;
    keys[0].ki.dwFlags = KEYEVENTF_EXTENDEDKEY;
    keys[1] = keys[0];
    keys[1].ki.dwFlags |= KEYEVENTF_KEYUP;
    return GetForegroundWindow() == window && SendInput(2, keys, sizeof(INPUT)) == 2;
}

void playback(bool toggle) {
    using winrt::Windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager;
    winrt::init_apartment();
    struct Uninitialize { ~Uninitialize() { winrt::uninit_apartment(); } } runtime;
    const auto manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync().get();
    const auto session = manager.GetCurrentSession();
    if (!session) throw "No active player";
    const auto info = session.GetPlaybackInfo();
    if (!info) throw "No active player with playback information";
    const auto controls = info.Controls();
    if (!controls || !controls.IsPlayPauseToggleEnabled())
        throw "No active player with Play/Pause support";
    if (toggle && !session.TryTogglePlayPauseAsync().get())
        throw "The current player rejected Play/Pause";
    std::puts(toggle ? "toggle" : "ready");
}
#endif
} // namespace

int main(int argc, char** argv) {
    try {
#ifdef _MSC_VER
        if (argc == 2) {
            const std::string command(argv[1]);
            if (command == "playback-access" || command == "play-pause") {
                playback(command == "play-pause");
                return 0;
            }
        }
#endif
        check(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "Initialize COM");
        struct Uninitialize { ~Uninitialize() { CoUninitialize(); } } com;
        if (argc == 2 && std::string(argv[1]) == "list") {
            list();
#ifdef _MSC_VER
        } else if (argc == 4 && std::string(argv[1]) == "seek") {
            std::puts(seek(argv[2], argv[3]) ? "sent" : "unavailable");
#endif
        } else if (argc == 4 && std::string(argv[1]) == "capture") {
            const bool system = std::string(argv[2]) == "system";
            const DWORD root = processId(argv[3]);
            capture(system ? root : processId(argv[2]), root, system);
        } else {
#ifdef _MSC_VER
            throw "Usage: audio-capture list | capture <id|system> <callRootPid> | playback-access | play-pause | seek <backward|forward> <windowId>";
#else
            throw "Usage: audio-capture list | capture <id|system> <callRootPid>";
#endif
        }
        return 0;
    } catch (const char* error) {
        std::fprintf(stderr, "audio-capture: %s\n", error);
#ifdef _MSC_VER
    } catch (const winrt::hresult_error& error) {
        std::fprintf(stderr, "audio-capture: Windows media control failed (0x%08lx)\n",
            static_cast<unsigned long>(error.code().value));
#endif
    } catch (...) {
        std::fprintf(stderr, "audio-capture: unexpected failure\n");
    }
    return 1;
}
