import AppKit
import AVFoundation
import CoreAudio
import CoreGraphics
import Darwin
import IOKit.hidsystem

struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

func check(_ status: OSStatus, _ operation: String) throws {
    if status != noErr { throw Failure("\(operation) failed (OSStatus \(status))") }
}

func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                               mElement: kAudioObjectPropertyElementMain)
}

func property<T>(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector, _ value: inout T) throws {
    var key = address(selector)
    var size = UInt32(MemoryLayout<T>.size)
    try withUnsafeMutablePointer(to: &value) { pointer in
        try check(AudioObjectGetPropertyData(id, &key, 0, nil, &size, pointer), "Read audio property")
    }
}

private func executablePath(_ pid: pid_t) -> String? {
    var executable = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    guard proc_pidpath(pid, &executable, UInt32(executable.count)) > 0 else { return nil }
    return String(cString: executable)
}

// Keep the outer app prefix, including the trailing slash. Electron helpers
// live in nested .app bundles under Contents/Frameworks.
private func applicationPrefix(_ path: String) -> String? {
    guard let marker = path.range(of: ".app/Contents/") else { return nil }
    return String(path[..<marker.upperBound])
}

private struct ProcessIdentity: Equatable {
    let pid: pid_t
    let path: String
    let startSeconds: UInt64
    let startMicroseconds: UInt64

    init(_ pid: pid_t) throws {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout.size(ofValue: info))
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
              let path = executablePath(pid) else { throw Failure("Audio process unavailable") }
        self.pid = pid
        self.path = path
        startSeconds = info.pbi_start_tvsec
        startMicroseconds = info.pbi_start_tvusec
    }

    func verify() throws {
        guard try ProcessIdentity(pid) == self else { throw Failure("Audio process changed") }
    }
}

struct AudioProcess {
    let object: AudioObjectID
    let pid: pid_t
    let active: Bool

    static func all() throws -> [AudioProcess] {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var key = address(kAudioHardwarePropertyProcessObjectList)
        var size: UInt32 = 0
        try check(AudioObjectGetPropertyDataSize(system, &key, 0, nil, &size), "Count audio processes")
        if size == 0 { return [] }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        try check(AudioObjectGetPropertyData(system, &key, 0, nil, &size, &ids), "List audio processes")
        return ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size).compactMap { object in
            var pid: pid_t = 0
            var active: UInt32 = 0
            // A process can exit between the list and the property queries.
            do {
                try property(object, kAudioProcessPropertyPID, &pid)
                try property(object, kAudioProcessPropertyIsRunningOutput, &active)
                return AudioProcess(object: object, pid: pid, active: active != 0)
            } catch { return nil }
        }
    }

    var ancestors: [pid_t]? {
        var path = [pid]
        var current = pid
        while current > 1 {
            var info = proc_bsdshortinfo()
            let size = Int32(MemoryLayout.size(ofValue: info))
            guard proc_pidinfo(current, PROC_PIDT_SHORTBSDINFO, 0, &info, size) == size else { return nil }
            let parent = pid_t(info.pbsi_ppid)
            if parent == 1 { break }
            guard parent > 1, !path.contains(parent) else { return nil }
            path.append(parent)
            current = parent
        }
        return path
    }

    var application: NSRunningApplication? {
        guard let path = executablePath(pid) else { return nil }
        // A terminal can launch an independent player. Only group helpers embedded in the same app.
        return ancestors?.compactMap { NSRunningApplication(processIdentifier: $0) }.first { app in
            guard let bundle = app.bundleURL, bundle.pathExtension == "app" else { return false }
            return app.activationPolicy != .prohibited && path.hasPrefix(bundle.path + "/")
        }
    }
}

struct App: Encodable {
    let id: String
    let label: String
}

func listApps() throws {
    var apps: [pid_t: App] = [:]
    for process in try AudioProcess.all() where process.active && process.pid > 0 {
        let app = process.application
        let pid = app?.processIdentifier ?? process.pid
        var name = [CChar](repeating: 0, count: 256)
        guard app != nil || proc_name(pid, &name, UInt32(name.count)) > 0 else { continue }
        apps[pid] = App(id: String(pid), label: app?.localizedName ?? String(cString: name))
    }
    let sorted = apps.values.sorted { $0.label.localizedStandardCompare($1.label) == .orderedAscending }
    try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(sorted))
}

private func targets(_ selected: ProcessIdentity?, excluding root: ProcessIdentity) throws -> [AudioObjectID] {
    try root.verify()
    try selected?.verify()
    let callBundle = applicationPrefix(root.path)
    let selectedBundle = selected.flatMap { applicationPrefix($0.path) }
    let ids = try AudioProcess.all().compactMap { process -> AudioObjectID? in
        // Never admit a process with unknown ancestry. A newly created call
        // process stays outside the tap even before the next refresh.
        guard process.active, process.pid > 1, let path = process.ancestors else { return nil }
        #if ROOMTONE_TEST
        // Restrict the test universe before running the production exclusion logic.
        // The entire call tree remains visible, including children created after startup.
        if !path.contains(testPlayer) && !path.contains(root.pid) { return nil }
        #endif
        guard !path.contains(root.pid), !path.contains(getpid()),
              let executable = executablePath(process.pid) else { return nil }
        // A detached helper can have launchd as its parent. Exclude every
        // executable in the call's bundle, even after reparenting.
        if let callBundle, executable.hasPrefix(callBundle) { return nil }
        if let bundleID = NSRunningApplication(processIdentifier: process.pid)?.bundleIdentifier,
           bundleID == "local.roomtone.desktop" || bundleID.hasPrefix("local.roomtone.desktop.") {
            return nil
        }
        if let selected {
            guard path.contains(selected.pid) else { return nil }
            // A terminal or launcher can have unrelated audio children.
            guard process.pid == selected.pid || selectedBundle.map({ executable.hasPrefix($0) }) == true
            else { return nil }
        }
        return process.object
    }
    // Fail closed on PID reuse while walking the process list.
    try root.verify()
    try selected?.verify()
    return ids.sorted()
}

final class PCMWriter {
    // Serialize writes across tap restarts and the silent startup period.
    static let queue = DispatchQueue(label: "desktop-call.pcm", qos: .userInitiated)
    private let slots = DispatchSemaphore(value: 16)
    private let buffers: [AVAudioPCMBuffer]
    private var next = 0
    private let converter: AVAudioConverter?
    private let output: AVAudioPCMBuffer
    private let bytesPerFrame: UInt32
    private let onError: (Error) -> Void

    init(format: AudioStreamBasicDescription, onError: @escaping (Error) -> Void) throws {
        var description = format
        guard let input = AVAudioFormat(streamDescription: &description),
              let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000,
                                         channels: 2, interleaved: true),
              format.mBytesPerFrame > 0, format.mSampleRate > 0 else {
            throw Failure("Unsupported audio format")
        }
        let frames: AVAudioFrameCount = 8192
        let capacity = AVAudioFrameCount(ceil(Double(frames) * 48_000 / format.mSampleRate)) + 256
        guard let converted = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else {
            throw Failure("Cannot allocate output buffer")
        }
        output = converted
        bytesPerFrame = format.mBytesPerFrame
        if input == target {
            converter = nil
        } else {
            guard let resampler = AVAudioConverter(from: input, to: target) else {
                throw Failure("Cannot convert audio to stereo 48 kHz")
            }
            converter = resampler
        }
        buffers = try (0..<16).map { _ in
            guard let buffer = AVAudioPCMBuffer(pcmFormat: input, frameCapacity: frames) else {
                throw Failure("Cannot allocate input buffer")
            }
            return buffer
        }
        self.onError = onError
    }

    // Only copy samples on the audio thread. A slow reader must never block Core Audio.
    func receive(_ input: UnsafePointer<AudioBufferList>) {
        let sources = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
        guard let first = sources.first, first.mDataByteSize > 0,
              slots.wait(timeout: .now()) == .success else { return }
        let buffer = buffers[next]
        let frames = first.mDataByteSize / bytesPerFrame
        let destinations = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
        guard frames <= buffer.frameCapacity, sources.count == destinations.count else {
            slots.signal()
            return
        }
        buffer.frameLength = frames
        for index in sources.indices {
            let source = sources[index]
            guard let data = source.mData, let target = destinations[index].mData,
                  source.mDataByteSize == destinations[index].mDataByteSize else {
                slots.signal()
                return
            }
            memcpy(target, data, Int(source.mDataByteSize))
        }
        next = (next + 1) % buffers.count
        Self.queue.async { [self] in
            defer { slots.signal() }
            do { try send(buffer) }
            catch { DispatchQueue.main.async { self.onError(error) } }
        }
    }

    private func send(_ input: AVAudioPCMBuffer) throws {
        let pcm: AVAudioPCMBuffer
        if let converter {
            var supplied = false
            var error: NSError?
            let status = converter.convert(to: output, error: &error) { _, flag in
                if supplied {
                    flag.pointee = .noDataNow
                    return nil
                }
                supplied = true
                flag.pointee = .haveData
                return input
            }
            if status == .error { throw error ?? Failure("Audio conversion failed") }
            pcm = output
        } else {
            pcm = input
        }
        let buffer = pcm.audioBufferList.pointee.mBuffers
        guard let data = buffer.mData else { return }
        try Self.writePCM(data, count: Int(buffer.mDataByteSize))
    }

    static func writePCM(_ pointer: UnsafeRawPointer, count: Int) throws {
        var data = pointer
        var remaining = count
        while remaining > 0 {
            let count = Darwin.write(STDOUT_FILENO, data, remaining)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { throw Failure("Audio output closed") }
            data = data.advanced(by: count)
            remaining -= count
        }
    }
}

final class Capture {
    private let selected: ProcessIdentity?
    private let root: ProcessIdentity
    private var tap = AudioObjectID(kAudioObjectUnknown)
    private var device = AudioObjectID(kAudioObjectUnknown)
    private var io: AudioDeviceIOProcID?
    private var running = false
    private var processIDs: [AudioObjectID] = []
    private var signals: [DispatchSourceSignal] = []
    private var refresh: DispatchSourceTimer?
    private var idle: DispatchSourceTimer?

    init(selected: pid_t?, root: pid_t) throws {
        self.selected = try selected.map(ProcessIdentity.init)
        self.root = try ProcessIdentity(root)
    }

    func start() throws {
        processIDs = try targets(selected, excluding: root)
        if selected != nil && processIDs.isEmpty {
            throw Failure("No eligible audio process. Start playback and refresh the source list.")
        }
        signal(SIGPIPE, SIG_IGN)
        for sig in [SIGINT, SIGTERM] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { [weak self] in self?.finish(nil) }
            source.resume()
            signals.append(source)
        }
        if processIDs.isEmpty { waitForOutput() }
        else { try openTap() }

        // Electron and browsers can spawn new audio processes after a call has started.
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + .milliseconds(300), repeating: .milliseconds(300))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            do { try self.updateTargets() }
            catch { self.finish(error) }
        }
        timer.resume()
        refresh = timer
    }

    private func waitForOutput() {
        // Keep the receiver's PCM clock alive without creating an empty or
        // global tap when the only active audio belongs to the call.
        let silence = [Float](repeating: 0, count: 960 * 2)
        let timer = DispatchSource.makeTimerSource(queue: PCMWriter.queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(20))
        timer.setEventHandler { [weak self] in
            do {
                try silence.withUnsafeBytes { bytes in
                    try PCMWriter.writePCM(bytes.baseAddress!, count: bytes.count)
                }
            } catch { DispatchQueue.main.async { self?.finish(error) } }
        }
        timer.resume()
        idle = timer
    }

    private func openTap() throws {
        idle?.cancel()
        idle = nil
        let description = CATapDescription(stereoMixdownOfProcesses: processIDs)
        description.isExclusive = false
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) { description.isProcessRestoreEnabled = false }
        #endif
        description.name = "Desktop Call Audio"
        description.isPrivate = true
        description.muteBehavior = .unmuted
        fputs("audio-capture: Opening audio tap\n", stderr)
        try check(AudioHardwareCreateProcessTap(description, &tap), "Create audio tap")

        var format = AudioStreamBasicDescription()
        try property(tap, kAudioTapPropertyFormat, &format)
        let writer = try PCMWriter(format: format) { [weak self] error in self?.finish(error) }
        let config: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Desktop Call Audio",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapUIDKey: description.uuid.uuidString,
                kAudioSubTapDriftCompensationKey: true
            ]]
        ]
        fputs("audio-capture: Opening audio device\n", stderr)
        try check(AudioHardwareCreateAggregateDevice(config as CFDictionary, &device), "Create aggregate device")
        try check(AudioDeviceCreateIOProcIDWithBlock(&io, device, nil) { _, input, _, _, _ in
            writer.receive(input)
        }, "Register audio callback")

        fputs("audio-capture: Starting capture\n", stderr)
        try check(AudioDeviceStart(device, io), "Start audio capture")
        running = true
    }

    private func updateTargets() throws {
        let updated = try targets(selected, excluding: root)
        guard processIDs != updated else { return }
        // A paused browser can release its output and start a different
        // helper on resume. Keep the tap until there is an active replacement.
        if selected != nil && updated.isEmpty { return }
        if updated.isEmpty {
            closeTap()
            processIDs = []
            waitForOutput()
            return
        }
        if !running {
            processIDs = updated
            try openTap()
            return
        }
        var description: CATapDescription?
        try property(tap, kAudioTapPropertyDescription, &description)
        guard let description else { throw Failure("Cannot read tap description") }
        description.processes = updated
        var key = address(kAudioTapPropertyDescription)
        var value = description
        try withUnsafePointer(to: &value) { pointer in
            try check(AudioObjectSetPropertyData(tap, &key, 0, nil, UInt32(MemoryLayout<CATapDescription>.size), pointer),
                      "Update audio processes")
        }
        processIDs = updated
    }

    private func closeTap() {
        if running { AudioDeviceStop(device, io) }
        if let io { AudioDeviceDestroyIOProcID(device, io) }
        if device != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(device) }
        if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
        running = false
        io = nil
        device = kAudioObjectUnknown
        tap = kAudioObjectUnknown
    }

    func stop() {
        refresh?.cancel()
        idle?.cancel()
        closeTap()
    }

    private func finish(_ error: Error?) {
        stop()
        if let error { fail(error) }
        exit(0)
    }
}

#if !ROOMTONE_TEST
func playPause() throws {
    guard CGPreflightPostEventAccess() else {
        throw Failure("Allow Roomtone in System Settings > Privacy & Security > Accessibility, then try Play/Pause again.")
    }

    // Build both events before posting so a construction failure cannot leave a key held down.
    let events = try [NX_KEYDOWN, NX_KEYUP].map { state -> CGEvent in
        let flags = Int(state) << 8
        guard let event = NSEvent.otherEvent(
            with: .systemDefined, location: .zero,
            modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(flags)),
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil,
            subtype: Int16(NX_SUBTYPE_AUX_CONTROL_BUTTONS),
            data1: (Int(NX_KEYTYPE_PLAY) << 16) | flags, data2: -1
        )?.cgEvent else {
            throw Failure("Cannot create the macOS Play/Pause event. Restart Roomtone and try again.")
        }
        return event
    }
    // macOS processes media-key down and up separately. A zero-duration pair
    // with an unset timestamp can be missed by the active player.
    events[0].post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.035)
    if let now = CGEvent(source: nil) { events[1].timestamp = now.timestamp }
    events[1].post(tap: .cghidEventTap)
    print("toggle")
}

private func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

private func element(_ parent: AXUIElement, _ key: String) -> AXUIElement? {
    guard let value = attribute(parent, key), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

private func bounds(_ window: AXUIElement) -> CGRect? {
    guard let position = attribute(window, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
          let size = attribute(window, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
          AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
    return CGRect(origin: origin, size: dimensions)
}

// Inspect only the focused element and its ancestors. A browser tab, an
// address bar, a text input or a volume slider is not a playback target.
private func playerFocused(_ focused: AXUIElement) -> Bool {
    var current = focused
    for depth in 0..<16 {
        guard let role = attribute(current, kAXRoleAttribute) as? String else { return false }
        switch role {
        case "AXVideo", "AXMovie": return true
        case "AXGroup", "AXLayoutArea", "AXGenericContainer": break
        case "AXButton" where depth == 0:
            let title = attribute(current, kAXTitleAttribute) as? String ?? ""
            let label = (title.isEmpty ? attribute(current, kAXDescriptionAttribute) as? String ?? "" : title).lowercased()
            guard label == "play" || label == "pause" || label.hasPrefix("play (") || label.hasPrefix("pause (")
                || label == "воспроизвести" || label == "пауза" else { return false }
        default: return false
        }
        let id = attribute(current, "AXDOMIdentifier") as? String
        let classes = attribute(current, "AXDOMClassList") as? [String] ?? []
        if id == "movie_player" || classes.contains(where: {
            ["html5-video-player", "jwplayer", "video-js", "plyr", "vjs-tech", "playerjs"].contains($0)
        }) { return true }
        guard let parent = element(current, kAXParentAttribute) else { return false }
        current = parent
    }
    return false
}

private func foregroundWindow(_ id: CGWindowID, _ pid: pid_t) -> CGRect? {
    guard let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier == pid,
          app.bundleIdentifier == "com.google.Chrome",
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                   kCGNullWindowID) as? [[String: Any]],
          let front = windows.first(where: { $0[kCGWindowLayer as String] as? Int == 0 }),
          front[kCGWindowOwnerPID as String] as? pid_t == pid,
          front[kCGWindowNumber as String] as? CGWindowID == id,
          let data = front[kCGWindowBounds as String] as? [String: Any] else { return nil }
    return CGRect(dictionaryRepresentation: data as CFDictionary)
}

private func seek(_ direction: String, _ id: CGWindowID) -> Bool {
    guard CGPreflightPostEventAccess(), AXIsProcessTrusted(),
          let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
          let frame = foregroundWindow(id, pid) else { return false }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.15)
    guard let window = element(app, kAXFocusedWindowAttribute), bounds(window) == frame,
          let focus = element(app, kAXFocusedUIElementAttribute),
          let owner = element(focus, kAXWindowAttribute), CFEqual(owner, window),
          playerFocused(focus) else { return false }

    let key: CGKeyCode = direction == "backward" ? 123 : 124
    let modifiers: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift, .maskSecondaryFn]
    guard let source = CGEventSource(stateID: .privateState),
          let down = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: false),
          let current = element(app, kAXFocusedUIElementAttribute), CFEqual(current, focus),
          foregroundWindow(id, pid) == frame,
          CGEventSource.flagsState(.combinedSessionState).intersection(modifiers).isEmpty,
          !CGEventSource.keyState(.combinedSessionState, key: key) else { return false }
    // Address the verified process directly. Never activate a window or
    // let the event fall through to a different application after a focus change.
    down.flags = []
    up.flags = []
    down.postToPid(pid)
    up.postToPid(pid)
    return true
}
#endif

func fail(_ error: Error) -> Never {
    fputs("audio-capture: \(error)\n", stderr)
    exit(1)
}

let args = CommandLine.arguments
#if ROOMTONE_TEST
let testPlayer = args.count == 5 ? pid_t(args[4]) ?? 0 : 0
guard testPlayer > 1 else { fail(Failure("Expected a controlled virtual player PID")) }
let captureArguments = 5
#else
let captureArguments = 4
#endif
do {
    #if !ROOMTONE_TEST
    // Only the presenter can request permission. A remote command only
    // preflights the existing grant and must never trigger the system prompt.
    if args.count == 2, args[1] == "playback-status" {
        print(CGPreflightPostEventAccess() ? "granted" : "not-determined")
        exit(0)
    }
    if args.count == 2, args[1] == "playback-access" {
        guard CGPreflightPostEventAccess() || CGRequestPostEventAccess() else {
            throw Failure("Accessibility permission required.")
        }
        print("ready")
        exit(0)
    }
    if args.count == 2, args[1] == "play-pause" {
        try playPause()
        exit(0)
    }
    if args.count == 4, args[1] == "seek", ["backward", "forward"].contains(args[2]),
       !args[3].isEmpty, args[3].utf8.allSatisfy({ (48...57).contains($0) }),
       let id = CGWindowID(args[3]), id != kCGNullWindowID {
        print(seek(args[2], id) ? "sent" : "unavailable")
        exit(0)
    }
    #endif
    if args.count == 2, args[1] == "list" {
        try listApps()
    } else if args.count == captureArguments, args[1] == "capture", let root = pid_t(args[3]), root > 1 {
        let selected = pid_t(args[2])
        guard args[2] == "system" || (selected ?? 0) > 1 else { throw Failure("Invalid application ID") }
        let capture = try Capture(selected: selected, root: root)
        do { try capture.start() }
        catch { capture.stop(); throw error }
        withExtendedLifetime(capture) { dispatchMain() }
    } else {
        throw Failure("Usage: audio-capture list | playback-status | playback-access | play-pause | seek <backward|forward> <windowId> | capture <id|system> <callRootPid>")
    }
} catch { fail(error) }
