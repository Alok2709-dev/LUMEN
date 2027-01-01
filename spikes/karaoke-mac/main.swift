// lumen-tap: feasibility spike for a LUMEN karaoke mode on macOS.
//
// Captures one app's audio with a Core Audio process tap (macOS 14.2+), mutes the
// app's own output while tapped, and plays the captured audio back through a private
// aggregate device: unchanged (pass), with a crude vocal cut (center), or silence (off).

import Foundation
import CoreAudio
import AudioToolbox
import Darwin

let toolVersion = "0.1.0"
let kElementMain: AudioObjectPropertyElement = 0

// MARK: - Global state used by cleanup and signal handlers (no captures allowed there)

enum G {
    static var tapID: AudioObjectID = 0
    static var aggregateID: AudioObjectID = 0
    static var procID: AudioDeviceIOProcID? = nil
    static var savedTermios = termios()
    static var termiosSaved = false
    static var cleanedUp = false
}

func restoreTerminal() {
    if G.termiosSaved {
        tcsetattr(STDIN_FILENO, TCSANOW, &G.savedTermios)
        G.termiosSaved = false
    }
}

/// Stops audio and removes the aggregate device and the tap. Safe to call many times.
func cleanupAudio() {
    if G.cleanedUp { return }
    G.cleanedUp = true
    if G.aggregateID != 0, let proc = G.procID {
        AudioDeviceStop(G.aggregateID, proc)
        AudioDeviceDestroyIOProcID(G.aggregateID, proc)
    }
    G.procID = nil
    if G.aggregateID != 0 {
        AudioHardwareDestroyAggregateDevice(G.aggregateID)
        G.aggregateID = 0
    }
    if G.tapID != 0 {
        if #available(macOS 14.2, *) {
            AudioHardwareDestroyProcessTap(G.tapID)
        }
        G.tapID = 0
    }
    restoreTerminal()
}

/// Crash path: destroy the tap first (this un-mutes the app), never wait on the IO thread.
func installCrashHandlers() {
    for sig in [SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT, SIGTRAP] {
        signal(sig) { s in
            alarm(2) // if cleanup hangs, SIGALRM kills us; the OS then drops our objects
            if G.tapID != 0 {
                if #available(macOS 14.2, *) { AudioHardwareDestroyProcessTap(G.tapID) }
                G.tapID = 0
            }
            if G.aggregateID != 0 {
                AudioHardwareDestroyAggregateDevice(G.aggregateID)
                G.aggregateID = 0
            }
            if G.termiosSaved { tcsetattr(STDIN_FILENO, TCSANOW, &G.savedTermios) }
            signal(s, SIG_DFL)
            raise(s)
        }
    }
    atexit { cleanupAudio() }
}

// MARK: - Small Core Audio helpers

func fourCC(_ status: OSStatus) -> String {
    let n = UInt32(bitPattern: status)
    let bytes = [UInt8((n >> 24) & 0xff), UInt8((n >> 16) & 0xff), UInt8((n >> 8) & 0xff), UInt8(n & 0xff)]
    if bytes.allSatisfy({ $0 >= 32 && $0 < 127 }) {
        return "'\(String(decoding: bytes, as: UTF8.self))' (\(status))"
    }
    return "\(status)"
}

func address(_ selector: AudioObjectPropertySelector,
             _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kElementMain)
}

func getValue<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
                 scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, initial: T) -> T? {
    var addr = address(selector, scope)
    var size = UInt32(MemoryLayout<T>.size)
    var value = initial
    let status = withUnsafeMutablePointer(to: &value) { ptr in
        AudioObjectGetPropertyData(object, &addr, 0, nil, &size, ptr)
    }
    return status == noErr ? value : nil
}

func getString(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var addr = address(selector)
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var value: Unmanaged<CFString>? = nil
    let status = withUnsafeMutablePointer(to: &value) { ptr in
        AudioObjectGetPropertyData(object, &addr, 0, nil, &size, ptr)
    }
    guard status == noErr, let v = value else { return nil }
    return v.takeRetainedValue() as String
}

func getObjectList(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
                   scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> [AudioObjectID] {
    var addr = address(selector, scope)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(object, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
    var list = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    let status = list.withUnsafeMutableBytes { raw in
        AudioObjectGetPropertyData(object, &addr, 0, nil, &size, raw.baseAddress!)
    }
    guard status == noErr else { return [] }
    return Array(list.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
}

func processName(_ pid: pid_t) -> String {
    var buf = [CChar](repeating: 0, count: 4096)
    let n = proc_pidpath(pid, &buf, UInt32(buf.count))
    guard n > 0 else { return "?" }
    let path = String(cString: buf)
    return (path as NSString).lastPathComponent
}

func defaultOutputDevice() -> AudioObjectID? {
    getValue(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice,
             initial: AudioObjectID(0)).flatMap { $0 == 0 ? nil : $0 }
}

func dB(_ x: Double) -> String {
    x <= 0 ? "  -inf" : String(format: "%6.1f", 20 * log10(x))
}

// MARK: - Permission helpers (TCC, private API, best effort: used only for diagnostics)

enum TCC {
    typealias PreflightFn = @convention(c) (CFString, CFDictionary?) -> Int32
    typealias RequestFn = @convention(c) (CFString, CFDictionary?, @escaping @convention(block) (Bool) -> Void) -> Void
    static let service = "kTCCServiceAudioCapture" as CFString
    static let handle = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW)

    /// 0 = granted, 1 = denied, other = not decided yet. nil = could not ask.
    static func preflight() -> Int32? {
        guard let h = handle, let sym = dlsym(h, "TCCAccessPreflight") else { return nil }
        return unsafeBitCast(sym, to: PreflightFn.self)(service, nil)
    }

    static func request(timeout: Double) -> Bool? {
        guard let h = handle, let sym = dlsym(h, "TCCAccessRequest") else { return nil }
        let sem = DispatchSemaphore(value: 0)
        var granted = false
        unsafeBitCast(sym, to: RequestFn.self)(service, nil) { ok in
            granted = ok
            sem.signal()
        }
        return sem.wait(timeout: .now() + timeout) == .timedOut ? nil : granted
    }
}

func printPermissionHelp() {
    print("""

    PERMISSION NEEDED: macOS must allow your terminal to record system audio.
      1. Open System Settings -> Privacy & Security -> Screen & System Audio Recording.
      2. Under "System Audio Recording Only" (or the main list), turn ON the app you are
         running this from (Terminal, iTerm, ...). Use "+" to add it if it is missing.
      3. Quit the terminal app completely (Cmd+Q), open it again, and re-run lumen-tap.

    """)
}

// MARK: - Usage

func printUsage() {
    print("""
    lumen-tap \(toolVersion): LUMEN karaoke feasibility spike (Core Audio process taps, macOS 14.2+)

    USAGE
      lumen-tap list
          List audio process objects: object ID, PID, bundle ID, running output/input.

      lumen-tap run --app <bundle-id> [--mode pass|center|off] [--seconds N] [--in-buffer N]
          Tap the app (e.g. com.spotify.client or com.apple.Music), mute its own output,
          and play the captured audio through lumen-tap instead.
            --app        bundle ID; helper processes "<bundle-id>.*" are included too
            --pid        tap one process by PID instead of --app
            --mode       pass   = unchanged (default)
                         center = crude vocal cut: out = (L - R) / 2 on both channels
                         off    = silence (proves the original output is muted)
            --seconds    stop automatically after N seconds
            --in-buffer  which input buffer of the aggregate device is the tap (default: last)

          Keys while running:  p = pass   c = center   o = off   q = quit   (Ctrl+C also quits)

      lumen-tap --help | --version
    """)
}

// MARK: - list

@available(macOS 14.2, *)
func listProcesses() {
    let system = AudioObjectID(kAudioObjectSystemObject)
    let objects = getObjectList(system, kAudioHardwarePropertyProcessObjectList)
    print("Core Audio process objects: \(objects.count)")
    print(String(format: "%-7@ %-7@ %-4@ %-4@ %-40@ %@", "OBJ" as NSString, "PID" as NSString,
                 "OUT" as NSString, "IN" as NSString, "BUNDLE ID" as NSString, "NAME" as NSString))
    for obj in objects {
        let pid = getValue(obj, kAudioProcessPropertyPID, initial: pid_t(-1)) ?? -1
        let bundle = getString(obj, kAudioProcessPropertyBundleID) ?? ""
        let out = (getValue(obj, kAudioProcessPropertyIsRunningOutput, initial: UInt32(0)) ?? 0) != 0
        let inp = (getValue(obj, kAudioProcessPropertyIsRunningInput, initial: UInt32(0)) ?? 0) != 0
        let lower = bundle.lowercased()
        let mark = (lower.hasPrefix("com.spotify.client") || lower.hasPrefix("com.apple.music")) ? "   <--" : ""
        print(String(format: "%-7u %-7d %-4@ %-4@ %-40@ %@%@", obj, pid,
                     (out ? "yes" : "-") as NSString, (inp ? "yes" : "-") as NSString,
                     (bundle.isEmpty ? "(none)" : bundle) as NSString,
                     processName(pid) as NSString, mark as NSString))
    }
    if let dev = defaultOutputDevice() {
        print("\nDefault output device: \(getString(dev, kAudioObjectPropertyName) ?? "?") (id \(dev))")
    }
    let taps = getObjectList(system, kAudioHardwarePropertyTapList)
    print("Process taps currently registered: \(taps.count)  (should be 0 when lumen-tap is not running)")
}

// MARK: - Audio engine (the IOProc runs on Core Audio's real-time thread)

final class Engine {
    var mode: Int32 = 0           // 0 = pass, 1 = center, 2 = off
    var inBufferIndex = -1        // -1 = last input buffer
    // meters (reset by the main thread once per second; small races are fine for a spike)
    var sumSquares: Double = 0
    var peak: Float = 0
    var samples = 0
    var callbacks = 0
    // first-callback layout, printed once by the main thread
    var layoutReady = false
    var layoutPrinted = false
    var inChannels = [Int](repeating: 0, count: 8)
    var outChannels = [Int](repeating: 0, count: 8)
    var inCount = 0
    var outCount = 0
    var inFramesSeen = 0
    var outFramesSeen = 0

    func process(_ inData: UnsafePointer<AudioBufferList>, _ outData: UnsafeMutablePointer<AudioBufferList>) {
        let inList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
        let outList = UnsafeMutableAudioBufferListPointer(outData)
        callbacks &+= 1

        if !layoutReady {
            inCount = inList.count
            outCount = outList.count
            for i in 0..<min(inList.count, 8) { inChannels[i] = Int(inList[i].mNumberChannels) }
            for i in 0..<min(outList.count, 8) { outChannels[i] = Int(outList[i].mNumberChannels) }
            if inList.count > 0, inList[0].mNumberChannels > 0 {
                inFramesSeen = Int(inList[0].mDataByteSize) / (4 * Int(inList[0].mNumberChannels))
            }
            if outList.count > 0, outList[0].mNumberChannels > 0 {
                outFramesSeen = Int(outList[0].mDataByteSize) / (4 * Int(outList[0].mNumberChannels))
            }
            layoutReady = true
        }

        // Pick the tap's input buffer (Float32, usually 2 interleaved channels).
        var inPtr: UnsafePointer<Float>? = nil
        var inCh = 0
        var inFrames = 0
        if inList.count > 0 {
            var idx = inBufferIndex < 0 ? inList.count - 1 : inBufferIndex
            if idx >= inList.count { idx = inList.count - 1 }
            let b = inList[idx]
            if let d = b.mData, b.mNumberChannels > 0 {
                inCh = Int(b.mNumberChannels)
                inFrames = Int(b.mDataByteSize) / (4 * inCh)
                inPtr = UnsafePointer(d.assumingMemoryBound(to: Float.self))
            }
        }

        // Meter the captured input.
        if let ip = inPtr {
            let n = inFrames * inCh
            var s: Double = 0
            var pk = peak
            for i in 0..<n {
                let x = ip[i]
                s += Double(x * x)
                let a = abs(x)
                if a > pk { pk = a }
            }
            sumSquares += s
            samples += n
            peak = pk
        }

        // Write output: channel 0 = left, channel 1 = right, other channels silent.
        let m = mode
        var totalOut = 0
        for b in outList { totalOut += Int(b.mNumberChannels) }
        var chanBase = 0
        for b in outList {
            let nch = Int(b.mNumberChannels)
            guard nch > 0, let d = b.mData else { chanBase += nch; continue }
            let out = d.assumingMemoryBound(to: Float.self)
            let frames = Int(b.mDataByteSize) / (4 * nch)
            for f in 0..<frames {
                var l: Float = 0
                var r: Float = 0
                if let ip = inPtr, f < inFrames {
                    l = ip[f * inCh]
                    r = inCh > 1 ? ip[f * inCh + 1] : l
                }
                var oL: Float = 0
                var oR: Float = 0
                if m == 0 {
                    oL = l; oR = r
                } else if m == 1 {
                    let side = (l - r) * 0.5
                    oL = side; oR = side
                }
                for c in 0..<nch {
                    let gc = chanBase + c
                    let v: Float
                    if totalOut == 1 { v = (oL + oR) * 0.5 }
                    else if gc == 0 { v = oL }
                    else if gc == 1 { v = oR }
                    else { v = 0 }
                    out[f * nch + c] = v
                }
            }
            chanBase += nch
        }
    }
}

let modeNames = ["pass", "center", "off"]

struct RunOptions {
    var app: String? = nil
    var pid: pid_t? = nil
    var mode: Int32 = 0
    var seconds: Double? = nil
    var inBuffer = -1
}

struct ToolError: Error, CustomStringConvertible {
    let description: String
    var permissionHint = false
}

@available(macOS 14.2, *)
func printLatency(device: AudioObjectID, label: String) {
    let rate = getValue(device, kAudioDevicePropertyNominalSampleRate, initial: Float64(0)) ?? 0
    let buffer = getValue(device, kAudioDevicePropertyBufferFrameSize, initial: UInt32(0)) ?? 0
    print("Latency of \(label) (sample rate \(Int(rate)) Hz, buffer \(buffer) frames):")
    var totalMs = 0.0
    for (name, scope) in [("input ", kAudioObjectPropertyScopeInput), ("output", kAudioObjectPropertyScopeOutput)] {
        let lat = getValue(device, kAudioDevicePropertyLatency, scope: scope, initial: UInt32(0)) ?? 0
        let safety = getValue(device, kAudioDevicePropertySafetyOffset, scope: scope, initial: UInt32(0)) ?? 0
        var streamLat: UInt32 = 0
        if let stream = getObjectList(device, kAudioDevicePropertyStreams, scope: scope).first {
            streamLat = getValue(stream, kAudioStreamPropertyLatency, initial: UInt32(0)) ?? 0
        }
        let frames = lat + safety + streamLat + buffer
        let ms = rate > 0 ? Double(frames) / rate * 1000 : 0
        totalMs += ms
        print(String(format: "  %@: device %u + safety %u + stream %u + buffer %u = %u frames = %.1f ms",
                     name as NSString, lat, safety, streamLat, buffer, frames, ms))
    }
    print(String(format: "  estimated extra delay (input + output): %.1f ms", totalMs))
}

@available(macOS 14.2, *)
func runTap(_ opt: RunOptions) throws {
    let system = AudioObjectID(kAudioObjectSystemObject)

    // 1. Find the app's process object(s).
    var targets: [AudioObjectID] = []
    var targetDesc: [String] = []
    for obj in getObjectList(system, kAudioHardwarePropertyProcessObjectList) {
        let pid = getValue(obj, kAudioProcessPropertyPID, initial: pid_t(-1)) ?? -1
        let bundle = getString(obj, kAudioProcessPropertyBundleID) ?? ""
        var match = false
        if let want = opt.pid { match = (pid == want) }
        if let app = opt.app?.lowercased(), !bundle.isEmpty {
            let b = bundle.lowercased()
            match = match || b == app || b.hasPrefix(app + ".")
        }
        if match {
            targets.append(obj)
            targetDesc.append("obj \(obj) pid \(pid) \(bundle.isEmpty ? processName(pid) : bundle)")
        }
    }
    guard !targets.isEmpty else {
        throw ToolError(description: "No Core Audio process found for \(opt.app ?? "pid \(opt.pid ?? -1)"). "
                        + "Open the app, start playing a song, then run `lumen-tap list` to check the bundle ID.")
    }
    print("Tapping \(targets.count) process object(s):")
    targetDesc.forEach { print("  - \($0)") }

    // 2. Permission check (best effort; the real test is whether the input is silent).
    switch TCC.preflight() {
    case .some(0):
        print("Permission (system audio recording): granted")
    case .some(1):
        print("Permission (system audio recording): DENIED")
        printPermissionHelp()
    case .some:
        print("Permission (system audio recording): not decided yet, asking macOS (a dialog may appear)...")
        switch TCC.request(timeout: 60) {
        case .some(true): print("Permission: granted")
        case .some(false): print("Permission: denied"); printPermissionHelp()
        case .none: print("Permission: no answer; continuing anyway")
        }
    case .none:
        print("Permission: could not check (continuing)")
    }

    // 3. Create the process tap: stereo mixdown, original output muted while we read it.
    let desc = CATapDescription(stereoMixdownOfProcesses: targets.map { NSNumber(value: $0) })
    desc.name = "LUMEN karaoke spike"
    desc.uuid = UUID()
    desc.muteBehavior = .mutedWhenTapped
    var tapID = AudioObjectID(0)
    var status = AudioHardwareCreateProcessTap(desc, &tapID)
    guard status == noErr, tapID != 0 else {
        throw ToolError(description: "AudioHardwareCreateProcessTap failed: \(fourCC(status))", permissionHint: true)
    }
    G.tapID = tapID
    print("Created process tap (id \(tapID), mute: mutedWhenTapped)")
    if let fmt = getValue(tapID, kAudioTapPropertyFormat, initial: AudioStreamBasicDescription()) {
        let isFloat = fmt.mFormatFlags & kAudioFormatFlagIsFloat != 0
        let interleaved = fmt.mFormatFlags & kAudioFormatFlagIsNonInterleaved == 0
        print("Tap format: \(Int(fmt.mSampleRate)) Hz, \(fmt.mChannelsPerFrame) ch, "
              + "\(fmt.mBitsPerChannel)-bit \(isFloat ? "float" : "int"), \(interleaved ? "interleaved" : "non-interleaved")")
    }

    // 4. Private aggregate device = default output device + the tap.
    guard let outDev = defaultOutputDevice(), let outUID = getString(outDev, kAudioDevicePropertyDeviceUID) else {
        throw ToolError(description: "Could not read the default output device.")
    }
    print("Output device: \(getString(outDev, kAudioObjectPropertyName) ?? "?") (\(outUID))")
    let aggDesc: [String: Any] = [
        kAudioAggregateDeviceNameKey: "LUMEN Karaoke Spike",
        kAudioAggregateDeviceUIDKey: "dev.alok.lumen.tap.aggregate." + UUID().uuidString,
        kAudioAggregateDeviceMainSubDeviceKey: outUID,
        kAudioAggregateDeviceIsPrivateKey: true,
        kAudioAggregateDeviceIsStackedKey: false,
        kAudioAggregateDeviceTapAutoStartKey: true,
        kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID]],
        kAudioAggregateDeviceTapListKey: [[
            kAudioSubTapUIDKey: desc.uuid.uuidString,
            kAudioSubTapDriftCompensationKey: true,
        ]],
    ]
    var aggID = AudioObjectID(0)
    status = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &aggID)
    guard status == noErr, aggID != 0 else {
        throw ToolError(description: "AudioHardwareCreateAggregateDevice failed: \(fourCC(status))", permissionHint: true)
    }
    G.aggregateID = aggID
    print("Created private aggregate device (id \(aggID))")

    // 5. IOProc: copy / process the tapped input into the output.
    let engine = Engine()
    engine.mode = opt.mode
    engine.inBufferIndex = opt.inBuffer
    var procID: AudioDeviceIOProcID? = nil
    status = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, nil) { _, inData, _, outData, _ in
        engine.process(inData, outData)
    }
    guard status == noErr, let proc = procID else {
        throw ToolError(description: "AudioDeviceCreateIOProcIDWithBlock failed: \(fourCC(status))")
    }
    G.procID = proc
    status = AudioDeviceStart(aggID, proc)
    guard status == noErr else {
        throw ToolError(description: "AudioDeviceStart failed: \(fourCC(status))", permissionHint: true)
    }
    print("Audio running. Mode: \(modeNames[Int(opt.mode)])\n")
    printLatency(device: aggID, label: "aggregate device")
    printLatency(device: outDev, label: "output device alone")
    print("\nKeys: p = pass, c = center (vocal cut), o = off (silence), q = quit\n")

    // 6. Keyboard (raw mode, Ctrl+C still works) and the 1-second status line.
    if isatty(STDIN_FILENO) != 0 {
        var t = termios()
        if tcgetattr(STDIN_FILENO, &t) == 0 {
            G.savedTermios = t
            G.termiosSaved = true
            t.c_lflag &= ~tcflag_t(ICANON | ECHO)
            tcsetattr(STDIN_FILENO, TCSANOW, &t)
        }
    }
    let keys = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
    keys.setEventHandler {
        var buf = [UInt8](repeating: 0, count: 64)
        let n = read(STDIN_FILENO, &buf, buf.count)
        if n <= 0 { keys.cancel(); return }
        for ch in buf.prefix(n) {
            switch Character(Unicode.Scalar(ch)).lowercased() {
            case "p": engine.mode = 0; print(">> mode: pass")
            case "c": engine.mode = 1; print(">> mode: center (vocal cut)")
            case "o": engine.mode = 2; print(">> mode: off (silence)")
            case "q": print(">> quitting"); cleanupAudio(); print("Cleaned up. Bye."); exit(0)
            default: break
            }
        }
    }
    keys.resume()

    let start = Date()
    var silentSeconds = 0
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + 1, repeating: 1)
    timer.setEventHandler {
        if engine.layoutReady && !engine.layoutPrinted {
            engine.layoutPrinted = true
            let ins = engine.inChannels.prefix(min(engine.inCount, 8)).map(String.init).joined(separator: ",")
            let outs = engine.outChannels.prefix(min(engine.outCount, 8)).map(String.init).joined(separator: ",")
            print("IO layout: \(engine.inCount) input buffer(s) [channels: \(ins)], "
                  + "\(engine.outCount) output buffer(s) [channels: \(outs)], "
                  + "frames in/out: \(engine.inFramesSeen)/\(engine.outFramesSeen)")
        }
        let n = engine.samples, sum = engine.sumSquares, pk = engine.peak, cb = engine.callbacks
        engine.samples = 0; engine.sumSquares = 0; engine.peak = 0; engine.callbacks = 0
        let rms = n > 0 ? (sum / Double(n)).squareRoot() : 0
        let playing = targets.contains {
            (getValue($0, kAudioProcessPropertyIsRunningOutput, initial: UInt32(0)) ?? 0) != 0
        }
        let t = Int(Date().timeIntervalSince(start))
        print(String(format: "[%4ds] mode %-6@ | in RMS %@ dBFS  peak %@ dBFS | callbacks %3d | app playing: %@",
                     t, modeNames[Int(engine.mode)] as NSString, dB(rms) as NSString, dB(Double(pk)) as NSString,
                     cb, (playing ? "yes" : "no") as NSString))
        if cb == 0 {
            print("   WARNING: no audio callbacks in the last second (device stopped or busy?)")
        } else if pk == 0 {
            silentSeconds += 1
            if playing {
                print("   WARNING: input is pure digital silence while the app is playing. Either the permission")
                print("            is missing, or the app blocks capture (DRM). Check the permission first.")
                if silentSeconds == 3 { printPermissionHelp() }
            } else {
                print("   (input silent: the app is not playing right now; press play)")
            }
        } else {
            silentSeconds = 0
        }
        if let limit = opt.seconds, Date().timeIntervalSince(start) >= limit {
            print(">> \(Int(limit)) s elapsed, stopping")
            cleanupAudio()
            print("Cleaned up. Bye.")
            exit(0)
        }
    }
    timer.resume()

    // Keep the sources alive for the life of the process.
    withExtendedLifetime((keys, timer)) {
        dispatchMain()
    }
}

// MARK: - Entry point

func parseRun(_ args: [String]) throws -> RunOptions {
    var opt = RunOptions()
    var i = 0
    func next() throws -> String {
        i += 1
        guard i < args.count else { throw ToolError(description: "Missing value for \(args[i - 1])") }
        return args[i]
    }
    while i < args.count {
        switch args[i] {
        case "--app": opt.app = try next()
        case "--pid":
            guard let p = pid_t(try next()) else { throw ToolError(description: "--pid needs a number") }
            opt.pid = p
        case "--mode":
            let m = try next()
            guard let idx = modeNames.firstIndex(of: m) else {
                throw ToolError(description: "--mode must be pass, center or off")
            }
            opt.mode = Int32(idx)
        case "--seconds":
            guard let s = Double(try next()), s > 0 else { throw ToolError(description: "--seconds needs a positive number") }
            opt.seconds = s
        case "--in-buffer":
            guard let b = Int(try next()), b >= 0 else { throw ToolError(description: "--in-buffer needs a number >= 0") }
            opt.inBuffer = b
        default:
            throw ToolError(description: "Unknown option: \(args[i])")
        }
        i += 1
    }
    guard opt.app != nil || opt.pid != nil else {
        throw ToolError(description: "run needs --app <bundle-id> (for example com.spotify.client) or --pid <pid>")
    }
    return opt
}

setvbuf(stdout, nil, _IOLBF, 0)
let args = Array(CommandLine.arguments.dropFirst())
let command = args.first ?? "--help"

switch command {
case "-h", "--help", "help":
    printUsage()
    exit(0)
case "--version", "version":
    print("lumen-tap \(toolVersion)")
    exit(0)
case "list", "run":
    break
default:
    print("Unknown command: \(command)\n")
    printUsage()
    exit(2)
}

let osv = ProcessInfo.processInfo.operatingSystemVersion
let osString = "\(osv.majorVersion).\(osv.minorVersion).\(osv.patchVersion)"
var signalSources: [DispatchSourceSignal] = []

@available(macOS 14.2, *)
func mainAvailable() -> Never {
    print("lumen-tap \(toolVersion) on macOS \(osString)")
    if command == "list" {
        listProcesses()
        exit(0)
    }

    signal(SIGPIPE, SIG_IGN)
    signal(SIGTSTP, SIG_IGN) // Ctrl+Z would freeze us while the app stays muted; use q instead
    installCrashHandlers()
    for sig in [SIGINT, SIGTERM, SIGHUP, SIGQUIT] {
        signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: DispatchQueue.global(qos: .userInitiated))
        src.setEventHandler {
            print("\n>> signal \(sig) received, cleaning up")
            cleanupAudio()
            print("Cleaned up. Bye.")
            exit(0)
        }
        src.resume()
        signalSources.append(src)
    }

    do {
        let opt = try parseRun(Array(args.dropFirst()))
        try runTap(opt)
    } catch let e as ToolError {
        cleanupAudio()
        print("ERROR: \(e.description)")
        if e.permissionHint { printPermissionHelp() }
        exit(1)
    } catch {
        cleanupAudio()
        print("ERROR: \(error)")
        exit(1)
    }
    exit(0)
}

if #available(macOS 14.2, *) {
    mainAvailable()
} else {
    print("Sorry: lumen-tap needs macOS 14.2 (Sonoma) or newer for Core Audio process taps.")
    print("This Mac runs macOS \(osString). Please update macOS and try again.")
    exit(1)
}
