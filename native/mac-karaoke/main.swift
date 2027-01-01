// lumen-karaoke: the LUMEN 4.3 Karaoke Lite helper for macOS 14.2+.
// LUMEN by Alok Shukla
//
// LUMEN's main process spawns this tool and talks to it with JSON lines:
//   stdin   {"cmd":"start","bundleId":"com.spotify.client","vocal":0.0}
//           {"cmd":"vocal","value":0.35}
//           {"cmd":"stop"}
//   stdout  {"event":"ready","version":"1.0.0","protocol":1,"supported":true}
//           {"event":"started","latencyMs":N}      (again after the tap is re-created)
//           {"event":"waiting"}                    (the app's audio went away; re-tapped when it's back)
//           {"event":"level","rmsDb":-18.5}        (captured music, twice a second)
//           {"event":"stopped"}
//           {"event":"error","code":"permission|unsupported-os|app-not-found|no-audio|failed|invalid","message":"..."}
//
// A Core Audio process tap captures the music app's audio and mutes the app's own output
// while tapped; a private aggregate device (default output + the tap) plays the karaoke
// mix from an IOProc instead:
//   karaoke = AP(L - R) / 2 + LR4(L + R) / 2   (centre cancel, bass below 180 Hz kept)
//   out     = v * AP(original) + (1 - v) * karaoke   (v = vocal level 0..1, 50 ms ramp)
// LR4 is a Linkwitz-Riley low-pass at 180 Hz and AP the allpass that matches it
// (LR4 low-pass + LR4 high-pass = AP). So the centre comes out as LP4 + v * HP4, two
// parts in phase: every v lands between 0% and 100% with no notch at the crossover, and
// v = 1 is the original at the same level (its phase turned a little below ~1 kHz).
//
// Safety: stdin EOF (LUMEN quit or crashed), SIGINT/SIGTERM/SIGHUP/SIGQUIT, crash signals
// and exit() all destroy the aggregate device and the tap, which un-mutes the app. If this
// process is killed outright, Core Audio drops its objects with it.
//
// `lumen-karaoke --version` and `lumen-karaoke --selftest` need no audio permission (CI).

import Foundation
import CoreAudio
import AudioToolbox
import Darwin

let helperVersion = "1.0.0"
let protocolVersion = 1
let maxLineBytes = 4096
let kElementMain: AudioObjectPropertyElement = 0
let crossoverHz = 180.0
let rampSeconds = 0.05

// MARK: - Global state for cleanup and signal handlers (no captures allowed there)

enum G {
    static var tapID: AudioObjectID = 0
    static var aggregateID: AudioObjectID = 0
    static var procID: AudioDeviceIOProcID? = nil
    static var exiting = false
}

/// Stops audio and removes the aggregate device and the tap (un-mutes the app). Idempotent.
func destroyAudioObjects() {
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
}

/// Crash path: destroy the tap first (this un-mutes the app), never wait on the IO thread.
func installCrashHandlers() {
    for sig in [SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT, SIGTRAP] {
        signal(sig) { s in
            alarm(2) // if cleanup hangs, SIGALRM kills us; Core Audio then drops our objects
            if G.tapID != 0 {
                if #available(macOS 14.2, *) { AudioHardwareDestroyProcessTap(G.tapID) }
                G.tapID = 0
            }
            if G.aggregateID != 0 {
                AudioHardwareDestroyAggregateDevice(G.aggregateID)
                G.aggregateID = 0
            }
            signal(s, SIG_DFL)
            raise(s)
        }
    }
    atexit { destroyAudioObjects() }
}

// MARK: - JSON lines out (main thread only)

func emit(_ obj: [String: Any]) {
    guard let json = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else { return }
    var data = json
    data.append(0x0A)
    let ok = data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
        guard let base = raw.baseAddress else { return true }
        var off = 0
        while off < raw.count {
            let n = write(STDOUT_FILENO, base + off, raw.count - off)
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            off += n
        }
        return true
    }
    if !ok { shutdownAndExit(0, notify: false) } // LUMEN is gone (EPIPE)
}

func emitError(_ code: String, _ message: String) {
    emit(["event": "error", "code": code, "message": message])
}

func shutdownAndExit(_ status: Int32, notify: Bool) -> Never {
    if !G.exiting {
        G.exiting = true
        let hadAudio = G.tapID != 0 || G.aggregateID != 0
        destroyAudioObjects()
        if notify && hadAudio { emit(["event": "stopped"]) }
    }
    destroyAudioObjects()
    exit(status)
}

// MARK: - Commands in (pure: unit-tested by --selftest)

enum Command: Equatable {
    case start(bundleId: String, vocal: Double)
    case vocal(Double)
    case stop
}

struct ParseError: Error {
    let message: String
}

/// Bundle IDs are passed to Core Audio only as a comparison string, but anything outside
/// [A-Za-z0-9.-] is refused anyway.
func isValidBundleId(_ s: String) -> Bool {
    let bytes = Array(s.utf8)
    guard !bytes.isEmpty, bytes.count <= 255 else { return false }
    for b in bytes {
        let ok = (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A) || b == 0x2E || b == 0x2D
        if !ok { return false }
    }
    return true
}

/// A JSON number (not a boolean), finite.
func jsonNumber(_ any: Any?) -> Double? {
    guard let n = any as? NSNumber else { return nil }
    if CFGetTypeID(n) == CFBooleanGetTypeID() { return nil }
    let d = n.doubleValue
    return d.isFinite ? d : nil
}

func parseCommand(_ line: String) -> Result<Command, ParseError> {
    guard line.utf8.count <= maxLineBytes else { return .failure(ParseError(message: "Line too long.")) }
    guard let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data, options: []),
          let dict = obj as? [String: Any] else {
        return .failure(ParseError(message: "Not a JSON object."))
    }
    guard let cmd = dict["cmd"] as? String else { return .failure(ParseError(message: "Missing cmd.")) }
    switch cmd {
    case "start":
        guard let bundle = dict["bundleId"] as? String, isValidBundleId(bundle) else {
            return .failure(ParseError(message: "bundleId must be 1-255 characters of A-Z, a-z, 0-9, '.' or '-'."))
        }
        var vocal = 0.0
        if dict.keys.contains("vocal") {
            guard let v = jsonNumber(dict["vocal"]), v >= 0, v <= 1 else {
                return .failure(ParseError(message: "vocal must be a number from 0 to 1."))
            }
            vocal = v
        }
        return .success(.start(bundleId: bundle, vocal: vocal))
    case "vocal":
        guard let v = jsonNumber(dict["value"]), v >= 0, v <= 1 else {
            return .failure(ParseError(message: "value must be a number from 0 to 1."))
        }
        return .success(.vocal(v))
    case "stop":
        return .success(.stop)
    default:
        return .failure(ParseError(message: "Unknown cmd."))
    }
}

// MARK: - DSP (real-time safe: no allocation, locks, Objective-C or Swift ARC in the IOProc)

struct Biquad {
    var b0 = 1.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0
    var z1 = 0.0, z2 = 0.0

    /// RBJ cookbook low-pass. Two of these at Q = 1/sqrt(2) make a Linkwitz-Riley (LR4) low-pass.
    static func lowPass(frequency: Double, q: Double, sampleRate: Double) -> Biquad {
        let w0 = 2 * Double.pi * frequency / sampleRate
        let cosw = cos(w0)
        let alpha = sin(w0) / (2 * q)
        let a0 = 1 + alpha
        var f = Biquad()
        f.b0 = (1 - cosw) / 2 / a0
        f.b1 = (1 - cosw) / a0
        f.b2 = (1 - cosw) / 2 / a0
        f.a1 = -2 * cosw / a0
        f.a2 = (1 - alpha) / a0
        return f
    }

    /// RBJ cookbook allpass. With the same frequency and Q = 1/sqrt(2) it equals the LR4
    /// low-pass plus the LR4 high-pass, so it delays the dry path exactly like the crossover.
    static func allPass(frequency: Double, q: Double, sampleRate: Double) -> Biquad {
        let w0 = 2 * Double.pi * frequency / sampleRate
        let cosw = cos(w0)
        let alpha = sin(w0) / (2 * q)
        let a0 = 1 + alpha
        var f = Biquad()
        f.b0 = (1 - alpha) / a0
        f.b1 = -2 * cosw / a0
        f.b2 = (1 + alpha) / a0
        f.a1 = -2 * cosw / a0
        f.a2 = (1 - alpha) / a0
        return f
    }

    @inline(__always) mutating func process(_ x: Double) -> Double {
        let y = b0 * x + z1
        z1 = b1 * x - a1 * y + z2
        z2 = b2 * x - a2 * y
        return y
    }

    @inline(__always) mutating func flushDenormals() {
        if abs(z1) < 1e-25 { z1 = 0 }
        if abs(z2) < 1e-25 { z2 = 0 }
    }
}

struct DSPState {
    var lp1 = Biquad()
    var lp2 = Biquad()
    var apL = Biquad()            // the dry path's allpass, one per channel
    var apR = Biquad()
    var vocal: Float = 0          // the ramped level (IO thread)
    var vocalTarget: Float = 0    // written by the main thread (one aligned 32-bit store)
    var rampStep: Float = 1.0 / 2400
    var inBufferIndex: Int = -1   // -1 = the last input buffer (the tap's stream)
    // Meter: the IO thread owns the accumulators and publishes about 4 times a second
    var accSquares: Double = 0
    var accPeak: Float = 0
    var accCount: Int = 0
    var publishEvery: Int = 12000
    var publishedMeanSquare: Double = 0
    var publishedPeak: Float = 0
    var publishSerial: UInt32 = 0
    var callbacks: UInt32 = 0
}

/// Fresh filters and ramp for a sample rate. Main thread, only while the IOProc is stopped.
func resetDSP(_ st: UnsafeMutablePointer<DSPState>, sampleRate: Double, vocal: Float) {
    let rate = sampleRate > 1000 ? sampleRate : 48000
    var s = DSPState()
    s.lp1 = Biquad.lowPass(frequency: crossoverHz, q: 0.5.squareRoot(), sampleRate: rate)
    s.lp2 = s.lp1
    // Must match the low-pass (same frequency and Q): a default Biquad() passes the dry
    // signal unchanged, and the crossover notch would be back
    s.apL = Biquad.allPass(frequency: crossoverHz, q: 0.5.squareRoot(), sampleRate: rate)
    s.apR = s.apL
    s.vocal = vocal
    s.vocalTarget = vocal
    s.rampStep = Float(1.0 / (rampSeconds * rate))
    s.publishEvery = max(256, Int(rate / 4))
    st.pointee = s
}

/// The karaoke mix for one IO cycle. Called on Core Audio's real-time thread (and by --selftest).
@inline(__always)
func karaokeProcess(_ st: UnsafeMutablePointer<DSPState>,
                    _ inList: UnsafeMutableAudioBufferListPointer,
                    _ outList: UnsafeMutableAudioBufferListPointer) {
    st.pointee.callbacks &+= 1

    // The tap's input buffer (Float32, usually 2 interleaved channels)
    var inPtr: UnsafePointer<Float>? = nil
    var inCh = 0
    var inFrames = 0
    let inCount = inList.count
    if inCount > 0 {
        var idx = st.pointee.inBufferIndex < 0 ? inCount - 1 : st.pointee.inBufferIndex
        if idx >= inCount { idx = inCount - 1 }
        let b = inList[idx]
        if let d = b.mData, b.mNumberChannels > 0 {
            inCh = Int(b.mNumberChannels)
            inFrames = Int(b.mDataByteSize) / (MemoryLayout<Float>.size * inCh)
            inPtr = UnsafePointer(d.assumingMemoryBound(to: Float.self))
        }
    }

    let outCount = outList.count
    var totalOut = 0
    var frames = 0
    for i in 0..<outCount {
        let b = outList[i]
        let nch = Int(b.mNumberChannels)
        totalOut += nch
        if nch > 0 {
            let n = Int(b.mDataByteSize) / (MemoryLayout<Float>.size * nch)
            if n > frames { frames = n }
        }
    }

    let target = st.pointee.vocalTarget
    let step = st.pointee.rampStep
    var v = st.pointee.vocal
    var lp1 = st.pointee.lp1
    var lp2 = st.pointee.lp2
    var apL = st.pointee.apL
    var apR = st.pointee.apR
    var acc = st.pointee.accSquares
    var peak = st.pointee.accPeak

    for f in 0..<frames {
        var l: Float = 0
        var r: Float = 0
        if let ip = inPtr, f < inFrames {
            l = ip[f * inCh]
            r = inCh > 1 ? ip[f * inCh + 1] : l
        }
        let a = max(abs(l), abs(r))
        if a > peak { peak = a }
        acc += Double(l * l + r * r) * 0.5

        if v < target {
            v = min(target, v + step)
        } else if v > target {
            v = max(target, v - step)
        }
        // The dry path and the side go through the crossover's allpass, so they stay in
        // phase with the low-passed centre (no notch around 180 Hz between 0% and 100%)
        let dl = Float(apL.process(Double(l)))
        let dr = Float(apR.process(Double(r)))
        let side = (dl - dr) * 0.5
        let bass = Float(lp2.process(lp1.process(Double(l + r) * 0.5)))
        let k = side + bass
        let oL = v * dl + (1 - v) * k
        let oR = v * dr + (1 - v) * k

        var chanBase = 0
        for i in 0..<outCount {
            let b = outList[i]
            let nch = Int(b.mNumberChannels)
            if nch > 0, let d = b.mData, f < Int(b.mDataByteSize) / (MemoryLayout<Float>.size * nch) {
                let out = d.assumingMemoryBound(to: Float.self)
                for c in 0..<nch {
                    let gc = chanBase + c
                    let value: Float
                    if totalOut == 1 { value = (oL + oR) * 0.5 }
                    else if gc == 0 { value = oL }
                    else if gc == 1 { value = oR }
                    else { value = 0 }
                    out[f * nch + c] = value
                }
            }
            chanBase += nch
        }
    }
    lp1.flushDenormals()
    lp2.flushDenormals()
    apL.flushDenormals()
    apR.flushDenormals()
    st.pointee.lp1 = lp1
    st.pointee.lp2 = lp2
    st.pointee.apL = apL
    st.pointee.apR = apR
    st.pointee.vocal = v

    let count = st.pointee.accCount + frames
    if count >= st.pointee.publishEvery {
        st.pointee.publishedMeanSquare = count > 0 ? acc / Double(count) : 0
        st.pointee.publishedPeak = peak
        st.pointee.publishSerial &+= 1
        st.pointee.accSquares = 0
        st.pointee.accPeak = 0
        st.pointee.accCount = 0
    } else {
        st.pointee.accSquares = acc
        st.pointee.accPeak = peak
        st.pointee.accCount = count
    }
}

let karaokeIOProc: AudioDeviceIOProc = { _, _, inInputData, _, outOutputData, _, clientData in
    guard let raw = clientData else { return noErr }
    karaokeProcess(raw.assumingMemoryBound(to: DSPState.self),
                   UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData)),
                   UnsafeMutableAudioBufferListPointer(outOutputData))
    return noErr
}

// Allocated once, never freed: the IOProc reads it through a raw pointer
let dsp: UnsafeMutablePointer<DSPState> = {
    let p = UnsafeMutablePointer<DSPState>.allocate(capacity: 1)
    p.initialize(to: DSPState())
    return p
}()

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

func defaultOutputDevice() -> AudioObjectID? {
    getValue(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice,
             initial: AudioObjectID(0)).flatMap { $0 == 0 ? nil : $0 }
}

/// A device's nominal sample rate, 0 if it can't be read.
func nominalRate(_ device: AudioObjectID) -> Float64 {
    getValue(device, kAudioDevicePropertyNominalSampleRate, initial: Float64(0)) ?? 0
}

/// Extra delay of the aggregate device: input + output (device, safety offset, stream, buffer).
func estimateLatencyMs(_ device: AudioObjectID) -> Int {
    let rate = getValue(device, kAudioDevicePropertyNominalSampleRate, initial: Float64(0)) ?? 0
    guard rate > 0 else { return 0 }
    let buffer = getValue(device, kAudioDevicePropertyBufferFrameSize, initial: UInt32(0)) ?? 0
    var frames: UInt32 = 0
    for scope in [kAudioObjectPropertyScopeInput, kAudioObjectPropertyScopeOutput] {
        let lat = getValue(device, kAudioDevicePropertyLatency, scope: scope, initial: UInt32(0)) ?? 0
        let safety = getValue(device, kAudioDevicePropertySafetyOffset, scope: scope, initial: UInt32(0)) ?? 0
        var streamLat: UInt32 = 0
        if let stream = getObjectList(device, kAudioDevicePropertyStreams, scope: scope).first {
            streamLat = getValue(stream, kAudioStreamPropertyLatency, initial: UInt32(0)) ?? 0
        }
        frames = frames &+ lat &+ safety &+ streamLat &+ buffer
    }
    return Int((Double(frames) / rate * 1000).rounded())
}

// MARK: - Permission (TCC, private API, best effort)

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

    /// Asks macOS (it may show a dialog, attributed to LUMEN); the answer arrives on the main queue.
    static func request(_ done: @escaping (Bool) -> Void) -> Bool {
        guard let h = handle, let sym = dlsym(h, "TCCAccessRequest") else { return false }
        unsafeBitCast(sym, to: RequestFn.self)(service, nil) { granted in
            DispatchQueue.main.async { done(granted) }
        }
        return true
    }
}

struct HelperError: Error {
    let code: String
    let message: String
}

// MARK: - Engine (main thread)

@available(macOS 14.2, *)
final class KaraokeEngine {
    var active = false              // a start was accepted and not stopped since
    var built = false               // tap + aggregate device + IOProc are running
    var awaitingPermission = false
    var seq = 0
    var bundleId = ""
    var vocal: Float = 0
    var targets: [AudioObjectID] = []
    var outputUID = ""
    var outputRate: Float64 = 0     // the output device's rate when the tap was built
    var heardAudio = false
    var silentTicks = 0
    var tick = 0
    var lastSerial: UInt32 = 0
    var lastMeanSquare: Double = 0
    var lastPeak: Float = 0
    var checkPending = false
    var timer: DispatchSourceTimer? = nil

    init() {
        // The app restarting / starting to play (its process list changes) and a new default
        // output (headphones plugged in) re-create the tap
        let system = AudioObjectID(kAudioObjectSystemObject)
        for selector in [kAudioHardwarePropertyProcessObjectList, kAudioHardwarePropertyDefaultOutputDevice] {
            var addr = address(selector)
            AudioObjectAddPropertyListenerBlock(system, &addr, DispatchQueue.main) { [weak self] _, _ in
                self?.scheduleCheck()
            }
        }
    }

    func handle(_ command: Command) {
        switch command {
        case let .start(bundle, v):
            start(bundle: bundle, vocal: Float(v))
        case let .vocal(v):
            vocal = Float(v)
            dsp.pointee.vocalTarget = vocal
        case .stop:
            stop(notify: true)
        }
    }

    func start(bundle: String, vocal v: Float) {
        if active { stop(notify: false) }
        seq += 1
        let mySeq = seq
        active = true
        bundleId = bundle
        vocal = v
        dsp.pointee.vocalTarget = v
        switch TCC.preflight() {
        case .some(1):
            fail("permission", "macOS does not allow LUMEN to record system audio.")
        case .some(0), .none:
            proceed(mySeq)
        case .some:
            awaitingPermission = true
            let asked = TCC.request { [weak self] granted in
                guard let self = self, mySeq == self.seq, self.active, self.awaitingPermission else { return }
                if granted { self.proceed(mySeq) }
                else { self.fail("permission", "macOS did not allow LUMEN to record system audio.") }
            }
            if !asked {
                proceed(mySeq)
            } else {
                // No answer in a minute: carry on (the silence watch reports a denial)
                DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self] in
                    guard let self = self, mySeq == self.seq, self.active, self.awaitingPermission else { return }
                    self.proceed(mySeq)
                }
            }
        }
    }

    func proceed(_ mySeq: Int) {
        guard mySeq == seq, active, !built else { return }
        awaitingPermission = false
        let found = findTargets(bundleId)
        if found.isEmpty {
            fail("app-not-found", "No audio process for \(bundleId). Open the app and press play.")
            return
        }
        do {
            try build(found)
            startTimer()
        } catch let e as HelperError {
            fail(e.code, e.message)
        } catch {
            fail("failed", "\(error)")
        }
    }

    func findTargets(_ bundle: String) -> [AudioObjectID] {
        let want = bundle.lowercased()
        var out: [AudioObjectID] = []
        for obj in getObjectList(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyProcessObjectList) {
            guard let b = getString(obj, kAudioProcessPropertyBundleID), !b.isEmpty else { continue }
            let lower = b.lowercased()
            if lower == want || lower.hasPrefix(want + ".") { out.append(obj) }
        }
        return out.sorted()
    }

    func targetsPlaying() -> Bool {
        targets.contains { (getValue($0, kAudioProcessPropertyIsRunningOutput, initial: UInt32(0)) ?? 0) != 0 }
    }

    func build(_ found: [AudioObjectID]) throws {
        // Stereo mixdown of the app's processes; the app's own output is muted while tapped
        let desc = CATapDescription(stereoMixdownOfProcesses: found)
        desc.name = "LUMEN Karaoke"
        desc.uuid = UUID()
        desc.muteBehavior = .mutedWhenTapped
        var tap = AudioObjectID(0)
        var status = AudioHardwareCreateProcessTap(desc, &tap)
        guard status == noErr, tap != 0 else {
            throw HelperError(code: "failed", message: "Could not create the audio tap: \(fourCC(status)).")
        }
        G.tapID = tap

        guard let outDev = defaultOutputDevice(), let outUID = getString(outDev, kAudioDevicePropertyDeviceUID) else {
            destroyAudioObjects()
            throw HelperError(code: "failed", message: "No sound output device.")
        }
        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "LUMEN Karaoke",
            kAudioAggregateDeviceUIDKey: "dev.alok.lumen.karaoke.aggregate." + UUID().uuidString,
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
        var agg = AudioObjectID(0)
        status = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &agg)
        guard status == noErr, agg != 0 else {
            destroyAudioObjects()
            throw HelperError(code: "failed", message: "Could not create the audio device: \(fourCC(status)).")
        }
        G.aggregateID = agg

        resetDSP(dsp, sampleRate: nominalRate(agg), vocal: vocal)
        // The meter starts over with this tap: the last tap's reading must not count as sound
        lastSerial = 0
        lastMeanSquare = 0
        lastPeak = 0

        var proc: AudioDeviceIOProcID? = nil
        status = AudioDeviceCreateIOProcID(agg, karaokeIOProc, UnsafeMutableRawPointer(dsp), &proc)
        guard status == noErr, let p = proc else {
            destroyAudioObjects()
            throw HelperError(code: "failed", message: "Could not create the audio callback: \(fourCC(status)).")
        }
        G.procID = p
        status = AudioDeviceStart(agg, p)
        guard status == noErr else {
            destroyAudioObjects()
            throw HelperError(code: "failed", message: "Could not start audio: \(fourCC(status)).")
        }
        targets = found
        outputUID = outUID
        outputRate = nominalRate(outDev) // read after the start, so our own device can't look like a change
        built = true
        heardAudio = false
        silentTicks = 0
        emit(["event": "started", "latencyMs": estimateLatencyMs(agg), "processes": found.count])
    }

    func teardown() {
        destroyAudioObjects()
        built = false
        targets = []
        outputUID = ""
        outputRate = 0
    }

    func stop(notify: Bool) {
        seq += 1
        active = false
        awaitingPermission = false
        timer?.cancel()
        timer = nil
        teardown()
        if notify { emit(["event": "stopped"]) }
    }

    func fail(_ code: String, _ message: String) {
        emitError(code, message)
        stop(notify: true)
    }

    func scheduleCheck() {
        guard active, !awaitingPermission, !checkPending else { return }
        checkPending = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self = self else { return }
            self.checkPending = false
            self.recheck()
        }
    }

    /// Re-create the tap when the app's processes, the default output device or its sample
    /// rate changed (the filters and the ramp are made for one rate).
    func recheck() {
        guard active, !awaitingPermission else { return }
        let found = findTargets(bundleId)
        if found.isEmpty {
            if built {
                teardown()
                emit(["event": "waiting"])
            }
            return
        }
        var uid = ""
        var rate: Float64 = 0
        if let dev = defaultOutputDevice() {
            uid = getString(dev, kAudioDevicePropertyDeviceUID) ?? ""
            rate = nominalRate(dev)
        }
        // Same device at a new rate (Audio MIDI Setup, a headset changing profile)
        let rateChanged = rate > 0 && outputRate > 0 && rate != outputRate
        if built && found == targets && uid == outputUID && !rateChanged { return }
        teardown()
        do {
            try build(found)
        } catch let e as HelperError {
            fail(e.code, e.message)
        } catch {
            fail("failed", "\(error)")
        }
    }

    func startTimer() {
        timer?.cancel()
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now() + 0.5, repeating: 0.5)
        t.setEventHandler { [weak self] in self?.onTick() }
        t.resume()
        timer = t
        tick = 0
    }

    func onTick() {
        guard active else { return }
        tick += 1
        if tick % 4 == 0 { recheck() } // fallback if a property listener was missed
        guard active, built else { return }
        let serial = dsp.pointee.publishSerial
        if serial != lastSerial {
            // A fresh reading from the IO thread (none while the IOProc isn't running)
            lastSerial = serial
            lastMeanSquare = dsp.pointee.publishedMeanSquare
            lastPeak = dsp.pointee.publishedPeak
            let db = lastMeanSquare > 1e-16 ? 10 * log10(lastMeanSquare) : -160
            emit(["event": "level", "rmsDb": (db * 10).rounded() / 10])
        }
        // Pure digital silence while the app is playing, and never any sound since the tap
        // was made: no permission or a protected stream. Give the app its sound back.
        if lastPeak > 0 {
            heardAudio = true
            silentTicks = 0
        } else if !heardAudio && targetsPlaying() {
            silentTicks += 1
            if silentTicks >= 12 {
                fail("no-audio", "Only silence reached LUMEN while the app was playing.")
            }
        }
    }
}

var engineInstance: AnyObject? = nil

@available(macOS 14.2, *)
func engine() -> KaraokeEngine {
    if let e = engineInstance as? KaraokeEngine { return e }
    let e = KaraokeEngine()
    engineInstance = e
    return e
}

// MARK: - Protocol loop

var tapsAvailable: Bool {
    if #available(macOS 14.2, *) { return true }
    return false
}

func handleLine(_ bytes: [UInt8]) {
    var b = bytes
    if b.last == 0x0D { b.removeLast() }
    if b.isEmpty { return }
    guard let line = String(bytes: b, encoding: .utf8) else {
        emitError("invalid", "Input is not UTF-8.")
        return
    }
    switch parseCommand(line) {
    case .failure(let e):
        emitError("invalid", e.message)
    case .success(let cmd):
        if #available(macOS 14.2, *) {
            engine().handle(cmd)
        } else {
            switch cmd {
            case .start:
                emitError("unsupported-os", "Karaoke needs macOS 14.2 or newer.")
                emit(["event": "stopped"])
            case .stop:
                emit(["event": "stopped"])
            case .vocal:
                break
            }
        }
    }
}

var inputBuffer: [UInt8] = []
var discardingLine = false
var keepAlive: [Any] = []

func serve() -> Never {
    signal(SIGPIPE, SIG_IGN)
    signal(SIGTSTP, SIG_IGN) // a stopped helper would keep the app muted
    installCrashHandlers()
    for sig in [SIGINT, SIGTERM, SIGHUP, SIGQUIT] {
        signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        src.setEventHandler { shutdownAndExit(0, notify: true) }
        src.resume()
        keepAlive.append(src)
    }

    let osv = ProcessInfo.processInfo.operatingSystemVersion
    emit(["event": "ready", "version": helperVersion, "protocol": protocolVersion, "supported": tapsAvailable,
          "os": "\(osv.majorVersion).\(osv.minorVersion).\(osv.patchVersion)"])
    if #available(macOS 14.2, *) { _ = engine() }

    let stdinSource = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
    stdinSource.setEventHandler {
        var buf = [UInt8](repeating: 0, count: 4096)
        let n = read(STDIN_FILENO, &buf, buf.count)
        if n == 0 { shutdownAndExit(0, notify: false) } // EOF: LUMEN quit or crashed
        if n < 0 {
            if errno == EINTR || errno == EAGAIN { return }
            shutdownAndExit(0, notify: false)
        }
        for byte in buf[0..<n] {
            if byte == 0x0A {
                if discardingLine {
                    discardingLine = false
                } else {
                    handleLine(inputBuffer)
                }
                inputBuffer.removeAll(keepingCapacity: true)
            } else if !discardingLine {
                inputBuffer.append(byte)
                if inputBuffer.count > maxLineBytes {
                    inputBuffer.removeAll(keepingCapacity: true)
                    discardingLine = true
                    emitError("invalid", "Line too long.")
                }
            }
        }
    }
    stdinSource.resume()
    keepAlive.append(stdinSource)
    dispatchMain()
}

// MARK: - Self-test (no audio hardware or permission needed)

func runSelfTest() -> Int32 {
    var checks = 0
    var failures: [String] = []
    func expect(_ ok: Bool, _ name: String) {
        checks += 1
        if !ok { failures.append(name) }
    }

    // Bundle IDs
    expect(isValidBundleId("com.spotify.client"), "bundle: spotify")
    expect(isValidBundleId("com.apple.Music"), "bundle: music")
    expect(isValidBundleId("org.foo-bar.App2"), "bundle: dash and digits")
    for bad in ["", "com.spotify client", "com;rm -rf", "com/evil", "caf\u{e9}.app", "a\nb", String(repeating: "a", count: 256)] {
        expect(!isValidBundleId(bad), "bundle rejected: \(bad.prefix(20))")
    }

    // Commands
    func parsed(_ s: String) -> Command? {
        if case .success(let c) = parseCommand(s) { return c }
        return nil
    }
    expect(parsed(#"{"cmd":"start","bundleId":"com.spotify.client","vocal":0.0}"#) == .start(bundleId: "com.spotify.client", vocal: 0), "cmd: start")
    expect(parsed(#"{"cmd":"start","bundleId":"com.apple.Music"}"#) == .start(bundleId: "com.apple.Music", vocal: 0), "cmd: start without vocal")
    expect(parsed(#"{"cmd":"vocal","value":0.35}"#) == .vocal(0.35), "cmd: vocal")
    expect(parsed(#"{"cmd":"vocal","value":1}"#) == .vocal(1), "cmd: vocal 1")
    expect(parsed(#"{"cmd":"stop"}"#) == .stop, "cmd: stop")
    let badCommands = [
        "", "not json", "[1,2]", "\"stop\"", "5", #"{"cmd":5}"#, #"{"cmd":"start"}"#,
        #"{"cmd":"start","bundleId":"a b"}"#, #"{"cmd":"start","bundleId":7}"#,
        #"{"cmd":"start","bundleId":"com.x","vocal":2}"#, #"{"cmd":"start","bundleId":"com.x","vocal":null}"#,
        #"{"cmd":"vocal","value":1.5}"#, #"{"cmd":"vocal","value":-0.1}"#, #"{"cmd":"vocal","value":true}"#,
        #"{"cmd":"vocal","value":"0.3"}"#, #"{"cmd":"vocal"}"#, #"{"cmd":"explode"}"#,
        "{\"cmd\":\"stop\",\"pad\":\"" + String(repeating: "x", count: maxLineBytes) + "\"}",
    ]
    for bad in badCommands {
        expect(parsed(bad) == nil, "cmd rejected: \(bad.prefix(30))")
    }

    // DSP on synthetic buffers
    let rate = 48000.0
    let frames = 512
    let st = UnsafeMutablePointer<DSPState>.allocate(capacity: 1)
    st.initialize(to: DSPState())
    defer { st.deinitialize(count: 1); st.deallocate() }

    let inData = UnsafeMutablePointer<Float>.allocate(capacity: frames * 2)
    let outData = UnsafeMutablePointer<Float>.allocate(capacity: frames * 4)
    let outData2 = UnsafeMutablePointer<Float>.allocate(capacity: frames)
    defer { inData.deallocate(); outData.deallocate(); outData2.deallocate() }
    let inList = AudioBufferList.allocate(maximumBuffers: 1)
    defer { free(inList.unsafeMutablePointer) }
    inList[0] = AudioBuffer(mNumberChannels: 2, mDataByteSize: UInt32(frames * 8), mData: UnsafeMutableRawPointer(inData))

    func stereoOut(_ channels: Int) -> UnsafeMutableAudioBufferListPointer {
        let list = AudioBufferList.allocate(maximumBuffers: 1)
        list[0] = AudioBuffer(mNumberChannels: UInt32(channels), mDataByteSize: UInt32(frames * 4 * channels), mData: UnsafeMutableRawPointer(outData))
        return list
    }

    /// Runs `blocks` blocks of a signal through the DSP; returns (input RMS, output L RMS, output R RMS) of the last half.
    func run(vocal: Float, blocks: Int, _ signal: (Int) -> (Float, Float)) -> (Double, Double, Double) {
        resetDSP(st, sampleRate: rate, vocal: vocal)
        let out = stereoOut(2)
        defer { free(out.unsafeMutablePointer) }
        var inSum = 0.0, lSum = 0.0, rSum = 0.0, n = 0
        for blk in 0..<blocks {
            for f in 0..<frames {
                let (l, r) = signal(blk * frames + f)
                inData[f * 2] = l
                inData[f * 2 + 1] = r
            }
            karaokeProcess(st, inList, out)
            if blk >= blocks / 2 {
                for f in 0..<frames {
                    let l = Double(inData[f * 2]), r = Double(inData[f * 2 + 1])
                    inSum += (l * l + r * r) / 2
                    lSum += Double(outData[f * 2]) * Double(outData[f * 2])
                    rSum += Double(outData[f * 2 + 1]) * Double(outData[f * 2 + 1])
                    n += 1
                }
            }
        }
        let d = Double(max(n, 1))
        return ((inSum / d).squareRoot(), (lSum / d).squareRoot(), (rSum / d).squareRoot())
    }
    func sine(_ hz: Double, _ i: Int, _ amp: Double = 0.5) -> Float { Float(amp * sin(2 * Double.pi * hz * Double(i) / rate)) }
    func ratioDb(_ out: Double, _ inp: Double) -> Double { 20 * log10(max(out, 1e-12) / max(inp, 1e-12)) }

    // Filters: unity DC gain (the low-pass and its matching allpass)
    let lp = Biquad.lowPass(frequency: crossoverHz, q: 0.5.squareRoot(), sampleRate: rate)
    expect(abs((lp.b0 + lp.b1 + lp.b2) / (1 + lp.a1 + lp.a2) - 1) < 1e-9, "biquad: unity DC gain")
    let ap = Biquad.allPass(frequency: crossoverHz, q: 0.5.squareRoot(), sampleRate: rate)
    expect(abs((ap.b0 + ap.b1 + ap.b2) / (1 + ap.a1 + ap.a2) - 1) < 1e-9, "allpass: unity DC gain")

    // Vocals 100%: the original (its phase turned by the allpass, its level unchanged)
    let pass = run(vocal: 1, blocks: 40) { i in (sine(440, i), sine(660, i, 0.3)) }
    expect(abs(ratioDb(pass.1, pass.0)) < 3 && pass.2 > 0, "mix: v=1 keeps both channels")
    // ...flat at every frequency, each channel on its own side (the stereo image is kept)
    for hz in [40.0, 120.0, 180.0, 300.0, 1000.0, 5000.0] {
        let onL = run(vocal: 1, blocks: 80) { i in (sine(hz, i), 0) }
        let onR = run(vocal: 1, blocks: 80) { i in (0, sine(hz, i)) }
        let lDb = ratioDb(onL.1, onL.0 * 2.0.squareRoot()) // input RMS counts the silent channel
        let rDb = ratioDb(onR.2, onR.0 * 2.0.squareRoot())
        expect(abs(lDb) < 0.1 && abs(rDb) < 0.1 && onL.2 == 0 && onR.1 == 0,
               "mix: v=1 is flat at \(Int(hz)) Hz (\(lDb), \(rDb) dB)")
    }

    // Between 0% and 100% the centre's level moves smoothly: no notch at the crossover.
    // (Without the allpass, a centred 180 Hz tone vanished completely at Vocals 33%.)
    for hz in [140.0, 180.0, 250.0] {
        func centredDb(_ v: Float) -> Double {
            let m = run(vocal: v, blocks: 80) { i in let s = sine(hz, i); return (s, s) }
            return ratioDb(m.1, m.0)
        }
        let low = centredDb(0)
        let high = centredDb(1)
        var previous = low
        for v: Float in [0.25, 1.0 / 3.0, 0.5, 0.75] {
            let db = centredDb(v)
            expect(db >= low - 0.1 && db <= high + 0.1 && db >= previous - 0.1,
                   "mix: centred \(Int(hz)) Hz at v=\(v) lies between the ends (\(db) dB; \(low)..\(high))")
            previous = db
        }
    }
    let notch33 = run(vocal: 1.0 / 3.0, blocks: 80) { i in let s = sine(crossoverHz, i); return (s, s) }
    let notch50 = run(vocal: 0.5, blocks: 80) { i in let s = sine(crossoverHz, i); return (s, s) }
    expect(ratioDb(notch33.1, notch33.0) >= -6 && ratioDb(notch50.1, notch50.0) >= -6,
           "mix: centred 180 Hz at v=1/3 and v=1/2 stays above -6 dB (\(ratioDb(notch33.1, notch33.0)), \(ratioDb(notch50.1, notch50.0)))")

    // Vocals 0%: a centred 1 kHz "voice" is removed
    let centre = run(vocal: 0, blocks: 80) { i in let s = sine(1000, i); return (s, s) }
    expect(ratioDb(max(centre.1, centre.2), centre.0) < -40, "karaoke: centred 1 kHz removed (\(Int(ratioDb(centre.1, centre.0))) dB)")
    // ...centred bass is kept
    let bass = run(vocal: 0, blocks: 80) { i in let s = sine(60, i); return (s, s) }
    expect(ratioDb(bass.1, bass.0) > -1.5 && ratioDb(bass.1, bass.0) < 0.5, "karaoke: centred 60 Hz bass kept (\(ratioDb(bass.1, bass.0)) dB)")
    // ...a hard-left instrument stays, at half level, on both channels
    let left = run(vocal: 0, blocks: 80) { i in (sine(2000, i), 0) }
    let leftDb = ratioDb(left.1, left.0 * 2.0.squareRoot()) // input RMS counts the silent right channel
    expect(leftDb > -7.5 && leftDb < -4.5 && abs(left.1 - left.2) < 1e-3, "karaoke: side kept (\(leftDb) dB)")

    // 50 ms ramp: the vocal level moves linearly (no jump) and arrives after rampSeconds
    resetDSP(st, sampleRate: rate, vocal: 0)
    st.pointee.vocalTarget = 1
    do {
        let out = stereoOut(2)
        defer { free(out.unsafeMutablePointer) }
        for f in 0..<(frames * 2) { inData[f] = 0 }
        var levels: [Float] = []
        for _ in 0..<6 {
            karaokeProcess(st, inList, out)
            levels.append(st.pointee.vocal)
        }
        let perBlock = Float(frames) / Float(rampSeconds * rate)
        expect(abs(levels[0] - perBlock) < 1e-3 && abs(levels[1] - 2 * perBlock) < 1e-3, "ramp: linear (\(levels[0]), \(levels[1]))")
        expect(levels[3] < 1 && levels[4] == 1 && levels[5] == 1, "ramp: reaches the target in 50 ms (\(levels))")
        st.pointee.vocalTarget = 0.35
        karaokeProcess(st, inList, out)
        expect(abs(st.pointee.vocal - (1 - perBlock)) < 1e-3, "ramp: down too")
    }

    // Output layouts: mono, non-interleaved, multichannel, no input. A steady (DC) input
    // at v=1, after the allpass has settled (its DC gain is 1): the output is the input.
    resetDSP(st, sampleRate: rate, vocal: 1)
    for f in 0..<frames { inData[f * 2] = 1; inData[f * 2 + 1] = 0.5 }
    do {
        let settle = stereoOut(2)
        defer { free(settle.unsafeMutablePointer) }
        for _ in 0..<40 { karaokeProcess(st, inList, settle) } // about 0.4 s
        func near(_ a: Float, _ b: Float) -> Bool { abs(a - b) < 1e-5 }

        let mono = AudioBufferList.allocate(maximumBuffers: 1)
        defer { free(mono.unsafeMutablePointer) }
        mono[0] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(frames * 4), mData: UnsafeMutableRawPointer(outData))
        karaokeProcess(st, inList, mono)
        expect(near(outData[7], 0.75), "layout: mono output is (L + R) / 2 (\(outData[7]))")

        let split = AudioBufferList.allocate(maximumBuffers: 2)
        defer { free(split.unsafeMutablePointer) }
        split[0] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(frames * 4), mData: UnsafeMutableRawPointer(outData))
        split[1] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(frames * 4), mData: UnsafeMutableRawPointer(outData2))
        karaokeProcess(st, inList, split)
        expect(near(outData[9], 1) && near(outData2[9], 0.5), "layout: non-interleaved L / R")

        let quad = stereoOut(4)
        defer { free(quad.unsafeMutablePointer) }
        karaokeProcess(st, inList, quad)
        expect(near(outData[4 * 3], 1) && near(outData[4 * 3 + 1], 0.5) && outData[4 * 3 + 2] == 0 && outData[4 * 3 + 3] == 0, "layout: extra channels silent")

        // No input from the start (fresh filters, nothing left ringing): silence
        resetDSP(st, sampleRate: rate, vocal: 1)
        let noInput = AudioBufferList.allocate(maximumBuffers: 1)
        defer { free(noInput.unsafeMutablePointer) }
        noInput[0] = AudioBuffer(mNumberChannels: 0, mDataByteSize: 0, mData: nil)
        let out = stereoOut(2)
        defer { free(out.unsafeMutablePointer) }
        for f in 0..<(frames * 2) { outData[f] = 9 }
        karaokeProcess(st, noInput, out)
        var silent = true
        for f in 0..<(frames * 2) where outData[f] != 0 { silent = false }
        expect(silent, "layout: no input gives silence")
    }

    // Meter publishes about 4 times a second
    resetDSP(st, sampleRate: rate, vocal: 0)
    do {
        let out = stereoOut(2)
        defer { free(out.unsafeMutablePointer) }
        for f in 0..<frames { inData[f * 2] = 0.5; inData[f * 2 + 1] = 0.5 }
        for _ in 0..<((Int(rate) / 4) / frames + 1) { karaokeProcess(st, inList, out) }
        expect(st.pointee.publishSerial == 1 && abs(st.pointee.publishedMeanSquare - 0.25) < 1e-6 && st.pointee.publishedPeak == 0.5, "meter: publishes mean square and peak")
    }

    let ok = failures.isEmpty
    emit(["event": "selftest", "ok": ok, "checks": checks, "failures": failures, "version": helperVersion,
          "tapsAvailable": tapsAvailable])
    return ok ? 0 : 1
}

// MARK: - Entry point

let args = Array(CommandLine.arguments.dropFirst())
switch args.first ?? "" {
case "--version":
    print("lumen-karaoke \(helperVersion)")
    exit(0)
case "--selftest":
    signal(SIGPIPE, SIG_IGN)
    exit(runSelfTest())
case "", "--serve":
    serve()
default:
    FileHandle.standardError.write("usage: lumen-karaoke [--serve | --version | --selftest]\n".data(using: .utf8)!)
    exit(2)
}
