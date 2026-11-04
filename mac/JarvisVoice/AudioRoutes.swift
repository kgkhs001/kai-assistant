// Where the sound goes: the Mac's audio devices (CoreAudio) and its paired Bluetooth devices (IOBluetooth).
//
// The engine reaches this through the Hands server, same route and token as everything else there:
//   POST http://127.0.0.1:4142/control   header X-Jarvis-Token   body {"action": "...", ...}
// Failures come back as 200 with {"error": "..."}, like the other Hands actions.
//
//   audioDevices                    -> {inputs: [Device], outputs: [Device], defaultInput, defaultOutput, micPolicy, micInUse}
//   audioSetOutput {name}           -> {ok, name, previous}
//   audioSetInput  {name}           -> {ok, name, previous, micPolicy}
//   bluetoothDevices                -> {authorization, poweredOn, devices: [{name, address, connected, kind}]}
//   bluetoothConnect {name, setDefault?: true, setInput?: false}
//                                   -> {ok, name, address, connected, audioDevice, defaultOutput, defaultInput}
//                                      (can take up to about 20 s: the client's timeout must be longer)
//   bluetoothDisconnect {name}      -> {ok, name, address, connected}
//   Device = {id, uid, name, transport, inputChannels, outputChannels, sampleRate, isDefaultInput, isDefaultOutput, inUse}
//
// If a name fits several devices: {error, candidates: [names]}. Pairing a new device isn't here: macOS wants that
// done by him, once, in System Settings → Bluetooth. Connecting only works for what's already paired.

import AppKit
import AudioToolbox
import CoreAudio
import CoreBluetooth
import Foundation
import IOBluetooth

enum AudioRoutes {
    struct Device {
        let id: AudioDeviceID
        let uid: String
        let name: String
        let transport: String
        let inputChannels: Int
        let outputChannels: Int
        let sampleRate: Double
        let inUse: Bool

        func json(defaultInput: AudioDeviceID, defaultOutput: AudioDeviceID) -> [String: Any] {
            ["id": Int(id), "uid": uid, "name": name, "transport": transport,
             "inputChannels": inputChannels, "outputChannels": outputChannels, "sampleRate": sampleRate,
             "isDefaultInput": id == defaultInput, "isDefaultOutput": id == defaultOutput, "inUse": inUse]
        }
    }

    /// What the telemetry and the route-change logic compare.
    struct Snapshot: Equatable {
        var input = ""
        var output = ""
        var inputTransport = ""
        var outputTransport = ""
        var inputRate = 0.0
        var outputRate = 0.0
    }

    // MARK: reading CoreAudio

    private static let system = AudioObjectID(kAudioObjectSystemObject)

    private static func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }

    private static func uint32(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
        var a = address(selector)
        var v = UInt32(0)
        var size = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(id, &a, 0, nil, &size, &v) == noErr ? v : nil
    }

    private static func float64(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> Double? {
        var a = address(selector)
        var v = Double(0)
        var size = UInt32(MemoryLayout<Double>.size)
        return AudioObjectGetPropertyData(id, &a, 0, nil, &size, &v) == noErr ? v : nil
    }

    private static func string(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String {
        var a = address(selector)
        var v: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &v) { AudioObjectGetPropertyData(id, &a, 0, nil, &size, $0) }
        guard status == noErr, let s = v?.takeRetainedValue() else { return "" }
        return s as String
    }

    private static func channels(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
        var a = address(kAudioDevicePropertyStreamConfiguration, scope)
        var size = UInt32(0)
        guard AudioObjectGetPropertyDataSize(id, &a, 0, nil, &size) == noErr, size > 0 else { return 0 }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { raw.deallocate() }
        guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, raw) == noErr else { return 0 }
        let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
        return list.reduce(0) { $0 + Int($1.mNumberChannels) }
    }

    private static func transportName(_ t: UInt32) -> String {
        switch t {
        case kAudioDeviceTransportTypeBuiltIn: return "builtin"
        case kAudioDeviceTransportTypeBluetooth: return "bluetooth"
        case kAudioDeviceTransportTypeBluetoothLE: return "bluetoothLE"
        case kAudioDeviceTransportTypeUSB: return "usb"
        case kAudioDeviceTransportTypeHDMI: return "hdmi"
        case kAudioDeviceTransportTypeDisplayPort: return "displayport"
        case kAudioDeviceTransportTypeAirPlay: return "airplay"
        case kAudioDeviceTransportTypeVirtual: return "virtual"
        case kAudioDeviceTransportTypeAggregate: return "aggregate"
        case kAudioDeviceTransportTypeThunderbolt: return "thunderbolt"
        case kAudioDeviceTransportTypeAVB: return "avb"
        case kAudioDeviceTransportTypeContinuityCaptureWired, kAudioDeviceTransportTypeContinuityCaptureWireless: return "continuity"
        default: return "other"
        }
    }

    private static func describe(_ id: AudioDeviceID) -> Device {
        Device(id: id, uid: string(id, kAudioDevicePropertyDeviceUID), name: string(id, kAudioObjectPropertyName),
               transport: transportName(uint32(id, kAudioDevicePropertyTransportType) ?? 0),
               inputChannels: channels(id, kAudioObjectPropertyScopeInput), outputChannels: channels(id, kAudioObjectPropertyScopeOutput),
               sampleRate: float64(id, kAudioDevicePropertyNominalSampleRate) ?? 0,
               inUse: (uint32(id, kAudioDevicePropertyDeviceIsRunningSomewhere) ?? 0) != 0)
    }

    /// Every real device. The aggregates macOS builds behind the scenes for voice processing aren't for him.
    static func devices() -> [Device] {
        var a = address(kAudioHardwarePropertyDevices)
        var size = UInt32(0)
        guard AudioObjectGetPropertyDataSize(system, &a, 0, nil, &size) == noErr else { return [] }
        var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(system, &a, 0, nil, &size, &ids) == noErr else { return [] }
        return ids.map(describe).filter { d in
            !d.name.isEmpty && !d.uid.hasPrefix("CADefaultDeviceAggregate") && !d.uid.hasPrefix("VPAUAggregate")
                && !d.name.hasPrefix("CADefaultDeviceAggregate") && !d.name.hasPrefix("VPAUAggregate")
        }
    }

    static func defaultDevice(input: Bool) -> AudioDeviceID {
        uint32(system, input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice) ?? 0
    }

    private static func setDefault(_ id: AudioDeviceID, input: Bool) -> OSStatus {
        var a = address(input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice)
        var v = id
        return AudioObjectSetPropertyData(system, &a, 0, nil, UInt32(MemoryLayout<AudioDeviceID>.size), &v)
    }

    static func snapshot() -> Snapshot {
        let i = defaultDevice(input: true), o = defaultDevice(input: false)
        var s = Snapshot()
        if i != 0 {
            let d = describe(i)
            s.input = d.name
            s.inputTransport = d.transport
            s.inputRate = d.sampleRate
        }
        if o != 0 {
            let d = describe(o)
            s.output = d.name
            s.outputTransport = d.transport
            s.outputRate = d.sampleRate
        }
        return s
    }

    /// Tell `changed` (on the main queue) whenever the default devices or the device list change.
    static func listen(_ changed: @escaping (String) -> Void) {
        let items: [(AudioObjectPropertySelector, String)] = [
            (kAudioHardwarePropertyDefaultInputDevice, "default_input"),
            (kAudioHardwarePropertyDefaultOutputDevice, "default_output"),
            (kAudioHardwarePropertyDevices, "device_list"),
        ]
        for (selector, name) in items {
            var a = address(selector)
            AudioObjectAddPropertyListenerBlock(system, &a, DispatchQueue.main) { _, _ in changed(name) }
        }
    }

    // MARK: what the voice needs to know

    /// A microphone exists (AVAudioEngine throws an uncatchable exception on a device with no input channels).
    static func hasInput() -> Bool {
        let i = defaultDevice(input: true)
        return i != 0 && channels(i, kAudioObjectPropertyScopeInput) > 0
    }

    private static let speakerWords = ["speaker", "soundbar", "soundlink", "boom", "pill", "homepod", "sonos", "echo", "tv", "car", "stereo", "receiver"]

    /// Bluetooth is usually headphones, but a Bluetooth speaker can be heard by the mic just like the built-in ones.
    /// Going by the name keeps this from needing the Bluetooth permission on every route change.
    static func looksLikeSpeaker(_ name: String) -> Bool {
        let words = VoiceText.words(name)
        return speakerWords.contains { w in words.contains { $0 == w || $0.hasPrefix(w) && w.count >= 5 } }
    }

    /// Can the mic hear what comes out of the default output?
    static func outputIsAudibleToMic() -> Bool {
        let o = defaultDevice(input: false)
        guard o != 0 else { return true }
        switch transportName(uint32(o, kAudioDevicePropertyTransportType) ?? 0) {
        case "bluetooth", "bluetoothLE":
            return looksLikeSpeaker(string(o, kAudioObjectPropertyName))
        case "builtin":
            var a = address(kAudioDevicePropertyDataSource, kAudioDevicePropertyScopeOutput)
            var source = UInt32(0)
            var size = UInt32(MemoryLayout<UInt32>.size)
            if AudioObjectGetPropertyData(o, &a, 0, nil, &size, &source) == noErr, source == 0x6864_706E /* hdpn */ { return false }
            return true
        default:
            return true
        }
    }

    /// Apple's voice processing builds an aggregate of the default input and output, and fails (error -10875, "client-side
    /// input and output formats do not match") for mismatched pairs such as a Bluetooth mic with the Mac's speakers. Known
    /// failures and far-away outputs aren't worth attempting. Nil means go ahead; otherwise why not.
    static func duplexObstacle() -> String? {
        let i = defaultDevice(input: true), o = defaultDevice(input: false)
        guard i != 0, o != 0 else { return "no_device" }
        if i == o { return nil }
        let input = describe(i), output = describe(o)
        if input.inputChannels == 0 { return "no_input_channels" }
        if ["bluetooth", "bluetoothLE", "virtual", "airplay", "aggregate", "continuity"].contains(input.transport) { return "mismatched_devices" }
        if ["bluetooth", "bluetoothLE", "airplay", "virtual", "aggregate"].contains(output.transport) { return "output_not_cancellable" }
        return nil
    }

    /// micPolicy "auto": always-on listening doesn't go through a Bluetooth headset. That would hold it in call mode
    /// (HFP: 16 kHz mono, for all his audio, all day) and flip the sample rate under the engine. The Mac's own mic listens
    /// instead, unless the lid is closed. "default": he picked the system input himself, use it.
    static var micPolicy: String { UserDefaults.standard.string(forKey: "voiceMicPolicy") ?? "auto" }

    private static func lidOpen() -> Bool {
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        var count = UInt32(0)
        guard CGGetOnlineDisplayList(16, &ids, &count) == .success else { return true }
        return ids.prefix(Int(count)).contains { CGDisplayIsBuiltin($0) != 0 }
    }

    /// The device the always-on listener should use instead of the system default, if any.
    static func micOverride() -> Device? {
        guard micPolicy == "auto" else { return nil }
        let i = defaultDevice(input: true)
        guard i != 0, ["bluetooth", "bluetoothLE"].contains(describe(i).transport), lidOpen() else { return nil }
        return devices().first { $0.transport == "builtin" && $0.inputChannels > 0 }
    }

    /// Point an input unit at a device. False if it refused, and the unit stays on the system default.
    static func use(_ device: Device, on unit: AudioUnit) -> Bool {
        var id = device.id
        return AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &id, UInt32(MemoryLayout<AudioDeviceID>.size)) == noErr
    }

    // MARK: Hands actions

    static func handles(_ action: String) -> Bool {
        ["audioDevices", "audioSetOutput", "audioSetInput", "bluetoothDevices", "bluetoothConnect", "bluetoothDisconnect"].contains(action)
    }

    static func perform(_ action: String, _ r: [String: Any]) -> [String: Any] {
        let result: [String: Any]
        switch action {
        case "audioDevices": return listDevices()
        case "audioSetOutput": result = setDevice(r, input: false)
        case "audioSetInput": result = setDevice(r, input: true)
        case "bluetoothDevices": return bluetoothList()
        case "bluetoothConnect": result = bluetoothConnect(r)
        case "bluetoothDisconnect": result = bluetoothDisconnect(r)
        default: return ["error": "Unknown action: \(action)"]
        }
        VoiceEvents.log("audio_control", ["action": action, "target": r["name"] as? String ?? "", "ok": result["error"] == nil, "error": result["error"] as? String ?? ""])
        return result
    }

    private static func listDevices() -> [String: Any] {
        let i = defaultDevice(input: true), o = defaultDevice(input: false)
        let all = devices()
        return ["inputs": all.filter { $0.inputChannels > 0 }.map { $0.json(defaultInput: i, defaultOutput: o) },
                "outputs": all.filter { $0.outputChannels > 0 }.map { $0.json(defaultInput: i, defaultOutput: o) },
                "defaultInput": i == 0 ? "" : describe(i).name, "defaultOutput": o == 0 ? "" : describe(o).name,
                "micPolicy": micPolicy, "micInUse": micOverride()?.name ?? (i == 0 ? "" : describe(i).name)]
    }

    private static func setDevice(_ r: [String: Any], input: Bool) -> [String: Any] {
        guard let query = r["name"] as? String, !query.isEmpty else { return ["error": "Say which device: {\"name\": \"...\"}."] }
        let list = devices().filter { input ? $0.inputChannels > 0 : $0.outputChannels > 0 }
        switch NameMatcher.best(query: query, names: list.map(\.name)) {
        case .none:
            return ["error": "No \(input ? "microphone" : "output") matches “\(query)”.", "candidates": list.map(\.name)]
        case .ambiguous(let picks):
            return ["error": "“\(query)” could be several devices.", "candidates": picks.map { list[$0].name }]
        case .match(let index):
            let device = list[index]
            let before = defaultDevice(input: input)
            let previous = before == 0 ? "" : describe(before).name
            let status = setDefault(device.id, input: input)
            guard status == noErr else { return ["error": "macOS refused to switch to \(device.name) (status \(status))."] }
            var out: [String: Any] = ["ok": true, "name": device.name, "previous": previous]
            if input {
                // He chose this mic: use it even if it's a Bluetooth one. Anything else: back to the automatic rule.
                if ["bluetooth", "bluetoothLE"].contains(device.transport) {
                    UserDefaults.standard.set("default", forKey: "voiceMicPolicy")
                } else {
                    UserDefaults.standard.removeObject(forKey: "voiceMicPolicy")
                }
                out["micPolicy"] = micPolicy
            }
            return out
        }
    }

    // MARK: Bluetooth (IOBluetooth wants the main thread; these are called from their own queue and wait for it)

    private static var permissionPrompt: CBCentralManager?

    private static func onMain<T>(timeout: TimeInterval = 5, _ body: @escaping () -> T) -> T? {
        if Thread.isMainThread { return body() }
        var out: T?
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
            out = body()
            done.signal()
        }
        return done.wait(timeout: .now() + timeout) == .success ? out : nil
    }

    private static func authorizationName() -> String {
        switch CBManager.authorization {
        case .allowedAlways: return "allowed"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown"
        }
    }

    /// Nil when Bluetooth may be used; otherwise what to tell him.
    private static func bluetoothObstacle() -> [String: Any]? {
        let auth = authorizationName()
        if auth == "allowed" { return nil }
        if auth == "notDetermined" {
            _ = onMain { if permissionPrompt == nil { permissionPrompt = CBCentralManager() } }
            return ["error": "macOS is asking for permission to use Bluetooth. He needs to click Allow; then try again.", "authorization": auth]
        }
        return ["error": "\(Hands.appName) isn't allowed to use Bluetooth. He needs to turn it on in System Settings → Privacy & Security → Bluetooth.", "authorization": auth]
    }

    private static func kind(_ d: IOBluetoothDevice) -> String {
        switch d.deviceClassMajor {
        case 1: return "computer"
        case 2: return "phone"
        case 4:
            switch d.deviceClassMinor {
            case 1, 2: return "headset"
            case 6: return "headphones"
            case 5, 7, 10: return "speaker"
            case 8: return "car"
            default: return "audio"
            }
        case 5: return "input"
        default: return "other"
        }
    }

    private static func paired() -> [IOBluetoothDevice] {
        (IOBluetoothDevice.pairedDevices() as? [IOBluetoothDevice]) ?? []
    }

    private static func bluetoothList() -> [String: Any] {
        if let stop = bluetoothObstacle() { return stop }
        let out: [String: Any]? = onMain {
            let powered = IOBluetoothHostController.default()?.powerState == kBluetoothHCIPowerStateON
            let list: [[String: Any]] = paired().map { ["name": $0.name ?? "", "address": $0.addressString ?? "", "connected": $0.isConnected(), "kind": kind($0)] }
            return ["authorization": "allowed", "poweredOn": powered, "devices": list]
        }
        return out ?? ["error": "The app is busy; try again."]
    }

    /// Runs on the main thread and picks the paired device he meant.
    private static func pick(_ query: String) -> (device: IOBluetoothDevice?, error: [String: Any]?) {
        let list = paired()
        let names = list.map { $0.name ?? "" }
        switch NameMatcher.best(query: query, names: names) {
        case .match(let i): return (list[i], nil)
        case .ambiguous(let picks): return (nil, ["error": "“\(query)” could be several paired devices.", "candidates": picks.map { names[$0] }])
        case .none: return (nil, ["error": "No paired Bluetooth device matches “\(query)”. New devices have to be paired once in System Settings → Bluetooth.", "candidates": names])
        }
    }

    private final class Connector: NSObject, @unchecked Sendable {
        let done = DispatchSemaphore(value: 0)
        var status: IOReturn = kIOReturnTimeout
        @objc func connectionComplete(_ device: IOBluetoothDevice!, status: IOReturn) {
            self.status = status
            done.signal()
        }
    }

    private static func bluetoothConnect(_ r: [String: Any]) -> [String: Any] {
        guard let query = r["name"] as? String, !query.isEmpty else { return ["error": "Say which device: {\"name\": \"...\"}."] }
        if let stop = bluetoothObstacle() { return stop }
        let connector = Connector()
        // The device object stays on the main thread; this thread only waits.
        let begun: (name: String, address: String, already: Bool, status: IOReturn, error: [String: Any]?)? = onMain {
            guard IOBluetoothHostController.default()?.powerState == kBluetoothHCIPowerStateON else {
                return ("", "", false, kIOReturnSuccess, ["error": "Bluetooth is off."])
            }
            let (found, problem) = pick(query)
            guard let device = found else { return ("", "", false, kIOReturnSuccess, problem) }
            let name = device.name ?? query
            let address = device.addressString ?? ""
            if device.isConnected() { return (name, address, true, kIOReturnSuccess, nil) }
            return (name, address, false, device.openConnection(connector), nil)
        }
        guard let begun else { return ["error": "The app is busy; try again."] }
        if let problem = begun.error { return problem }
        if !begun.already {
            guard begun.status == kIOReturnSuccess else { return ["error": "Couldn't start connecting to \(begun.name) (status \(begun.status))."] }
            guard connector.done.wait(timeout: .now() + 12) == .success, connector.status == kIOReturnSuccess else {
                return ["error": "\(begun.name) didn't connect. It's probably off, in its case, out of range, or connected to something else.", "name": begun.name, "address": begun.address, "connected": false]
            }
        }
        // The connection is up; macOS brings up the audio profiles a moment later and the sound device appears.
        var audio: Device?
        let dashed = begun.address.replacingOccurrences(of: ":", with: "-").uppercased()
        for _ in 0..<20 {
            audio = devices().first { !dashed.isEmpty && $0.uid.uppercased().hasPrefix(dashed) } ?? devices().first { $0.name == begun.name }
            if audio != nil { break }
            usleep(300_000)
        }
        if let audio {
            if (r["setDefault"] as? Bool) ?? true, audio.outputChannels > 0 { _ = setDefault(audio.id, input: false) }
            if (r["setInput"] as? Bool) ?? false, audio.inputChannels > 0 {
                _ = setDefault(audio.id, input: true)
                UserDefaults.standard.set("default", forKey: "voiceMicPolicy")
            }
        }
        let snap = snapshot()
        return ["ok": true, "name": begun.name, "address": begun.address, "connected": true, "audioDevice": audio?.name ?? "",
                "defaultOutput": snap.output, "defaultInput": snap.input]
    }

    private static func bluetoothDisconnect(_ r: [String: Any]) -> [String: Any] {
        guard let query = r["name"] as? String, !query.isEmpty else { return ["error": "Say which device: {\"name\": \"...\"}."] }
        if let stop = bluetoothObstacle() { return stop }
        let begun: (name: String, address: String, status: IOReturn, error: [String: Any]?)? = onMain {
            let (found, problem) = pick(query)
            guard let device = found else { return ("", "", kIOReturnSuccess, problem) }
            return (device.name ?? query, device.addressString ?? "", device.isConnected() ? device.closeConnection() : kIOReturnSuccess, nil)
        }
        guard let begun else { return ["error": "The app is busy; try again."] }
        if let problem = begun.error { return problem }
        guard begun.status == kIOReturnSuccess else { return ["error": "Couldn't disconnect \(begun.name) (status \(begun.status))."] }
        usleep(500_000)
        let still: Bool = onMain { pick(query).device?.isConnected() ?? false } ?? false
        return ["ok": !still, "name": begun.name, "address": begun.address, "connected": still]
    }
}
