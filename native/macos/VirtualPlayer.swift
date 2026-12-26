// Test-only source. Address a specific virtual device through HAL, never the default output.
import CoreAudio
import Foundation

enum PlayerError: Error {
    case unavailable, unexpectedFormat, audio(OSStatus)
}

func check(_ status: OSStatus) throws {
    if status != noErr { throw PlayerError.audio(status) }
}

func blackHole() throws -> AudioDeviceID {
    let uid = "BlackHole2ch_UID" as CFString
    var device = AudioDeviceID(kAudioObjectUnknown)
    var key = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
                                         mScope: kAudioObjectPropertyScopeGlobal,
                                         mElement: kAudioObjectPropertyElementMain)
    var size = UInt32(MemoryLayout.size(ofValue: device))
    try withUnsafePointer(to: uid) { pointer in
        try check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &key,
             UInt32(MemoryLayout<CFString>.size), pointer, &size, &device))
    }
    guard device != kAudioObjectUnknown else { throw PlayerError.unavailable }
    key.mSelector = kAudioDevicePropertyTransportType
    var transport: UInt32 = 0
    try check(AudioObjectGetPropertyData(device, &key, 0, nil, &size, &transport))
    guard transport == kAudioDeviceTransportTypeVirtual else { throw PlayerError.unavailable }
    key.mSelector = kAudioDevicePropertyStreamFormat
    key.mScope = kAudioObjectPropertyScopeOutput
    var format = AudioStreamBasicDescription()
    size = UInt32(MemoryLayout.size(ofValue: format))
    try check(AudioObjectGetPropertyData(device, &key, 0, nil, &size, &format))
    guard format.mSampleRate == 48000, format.mChannelsPerFrame == 2,
          format.mFormatID == kAudioFormatLinearPCM, format.mBytesPerFrame == 8,
          format.mFormatFlags & kAudioFormatFlagIsFloat != 0 else { throw PlayerError.unexpectedFormat }
    return device
}

func play(_ frequency: Int) throws {
    let device = try blackHole()
    let wave = (0..<48000).map { frame in
        Float(0.12 * sin(2 * Double.pi * Double(frame * frequency) / 48000))
    }
    var index = 0
    var proc: AudioDeviceIOProcID?
    try check(AudioDeviceCreateIOProcIDWithBlock(&proc, device, nil) { _, _, _, output, _ in
        let buffers = UnsafeMutableAudioBufferListPointer(output)
        guard buffers.count == 1, buffers[0].mNumberChannels == 2,
              let data = buffers[0].mData?.assumingMemoryBound(to: Float.self) else { return }
        for sample in stride(from: 0, to: Int(buffers[0].mDataByteSize) / 4, by: 2) {
            data[sample] = wave[index]
            data[sample + 1] = wave[index]
            index = (index + 1) % wave.count
        }
    })
    guard let proc else { throw PlayerError.unavailable }
    defer { AudioDeviceDestroyIOProcID(device, proc) }
    try check(AudioDeviceStart(device, proc))
    defer { AudioDeviceStop(device, proc) }
    print("BlackHole 2ch")
    fflush(stdout)
    _ = readLine()
}

do {
    guard CommandLine.arguments.count == 2, let frequency = Int(CommandLine.arguments[1]),
          (1...20000).contains(frequency) else { throw PlayerError.unexpectedFormat }
    try play(frequency)
} catch {
    fputs("Virtual player unavailable: \(error)\n", stderr)
    exit(1)
}
