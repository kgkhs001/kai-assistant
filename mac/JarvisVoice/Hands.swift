// Hands — lets the engine see and use this Mac: screenshots, mouse, keyboard, the controls inside
// any app (Accessibility), menus, and AppleScript. It lives inside the app (Kairo.app) so the macOS
// permissions (Accessibility, Screen Recording, Automation) are granted to it once.
//
// The engine talks to it at http://127.0.0.1:4142/control. Every request must carry the secret from
// ~/.jarvis/jarvis.control-token (rewritten at each launch), so web pages and other apps can't drive
// the mouse. Coordinates are "screenshot pixels"; the conversion to screen points happens here.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import Network

// MARK: - Control server

final class ControlServer {
    private let netQueue = DispatchQueue(label: "jarvis.control.net")
    private let workQueue = DispatchQueue(label: "jarvis.control.work")
    private var listener: NWListener?
    private var token = ""
    private var failures = 0
    private let hands = Hands()
    /// Bluetooth connects can take 20 seconds; the mouse and keyboard shouldn't wait for them.
    private let audioQueue = DispatchQueue(label: "jarvis.control.audio")

    static var home: String {
        if let h = ProcessInfo.processInfo.environment["JARVIS_HOME"], !h.isEmpty { return h }
        return NSHomeDirectory() + "/.jarvis"
    }

    func start() {
        // One secret per launch, written only once this copy owns the port. Writing it while another copy holds the
        // port (as the retry loop used to, every 5 seconds) leaves that copy unreachable: the engine reads the new
        // token, the listener still expects the old one, and everything gets a 403 ("hands running: false").
        if token.isEmpty { token = ControlServer.newSecret() }
        let raw = UInt16(ProcessInfo.processInfo.environment["JARVIS_CONTROL_PORT"] ?? "") ?? 4142
        guard let port = NWEndpoint.Port(rawValue: raw) else { return }
        let params = NWParameters.tcp
        params.requiredInterfaceType = .loopback
        params.allowLocalEndpointReuse = true
        do {
            let l = try NWListener(using: params, on: port)
            l.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
            l.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    guard let self else { return }
                    ControlServer.writeToken(self.token)
                    self.failures = 0
                    NSLog("Hands: listening on port \(raw)")
                    VoiceEvents.log("hands_listener", ["state": "ready", "port": Int(raw)])
                case .failed(let error):
                    guard let self else { return }
                    self.failures += 1
                    let delay = min(5.0, Double(self.failures))
                    NSLog("Hands: listener failed (\(error)); retrying in \(Int(delay)) seconds")
                    if self.failures == 1 { ControlServer.reportHolder(port: raw, error: "\(error)") }
                    self.listener?.cancel()
                    self.listener = nil
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.start() }
                default:
                    break
                }
            }
            l.start(queue: netQueue)
            listener = l
        } catch {
            NSLog("Hands: couldn't listen on port \(raw): \(error)")
            VoiceEvents.log("hands_listener", ["state": "failed", "port": Int(raw), "error": "\(error)"])
        }
    }

    /// Say who owns the port, so "address already in use" can be explained afterwards.
    private static func reportHolder(port: UInt16, error: String) {
        DispatchQueue.global(qos: .utility).async {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
            p.arguments = ["-nP", "-iTCP:\(port)", "-sTCP:LISTEN", "-Fpc"]
            let out = Pipe()
            p.standardOutput = out
            p.standardError = FileHandle.nullDevice
            var holder = ""
            if (try? p.run()) != nil {
                holder = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                    .split(separator: "\n").joined(separator: " ")
                p.waitUntilExit()
            }
            VoiceEvents.log("hands_listener", ["state": "failed", "port": Int(port), "error": error, "holder": holder])
        }
    }

    /// Only one copy of the app should be listening to the microphone and holding the port. A copy left over
    /// from before an update is asked to quit, then made to.
    static func evictOtherInstances() {
        guard let id = Bundle.main.bundleIdentifier else { return }
        let me = ProcessInfo.processInfo.processIdentifier
        let others = NSRunningApplication.runningApplications(withBundleIdentifier: id).filter { $0.processIdentifier != me }
        for other in others {
            VoiceEvents.log("instance_evicted", ["pid": Int(other.processIdentifier)])
            other.terminate()
        }
        guard !others.isEmpty else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
            for other in others where !other.isTerminated { other.forceTerminate() }
        }
    }

    /// A fresh secret for this launch.
    static func newSecret() -> String {
        (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
    }

    /// Hand the secret to the engine in a file readable only by this user.
    static func writeToken(_ t: String) {
        let dir = home
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let path = dir + "/jarvis.control-token"
        do {
            try Data(t.utf8).write(to: URL(fileURLWithPath: path), options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
        } catch {
            NSLog("Hands: couldn't write the control token: \(error)")
        }
    }

    static func isLoopback(_ endpoint: NWEndpoint) -> Bool {
        guard case let .hostPort(host, _) = endpoint else { return false }
        switch host {
        case .ipv4(let a): return a.isLoopback
        case .ipv6(let a): return a.isLoopback || (a.asIPv4?.isLoopback ?? false)
        case .name(let n, _): return n == "localhost"
        @unknown default: return false
        }
    }

    private func accept(_ conn: NWConnection) {
        guard ControlServer.isLoopback(conn.endpoint) else {
            conn.cancel()
            return
        }
        conn.start(queue: netQueue)
        receive(conn, Data())
    }

    enum Parsed {
        case incomplete
        case bad
        case request(method: String, path: String, headers: [String: String], body: Data)
    }

    static func parse(_ buf: Data) -> Parsed {
        guard let headEnd = buf.range(of: Data("\r\n\r\n".utf8)) else { return buf.count > 65_536 ? .bad : .incomplete }
        let head = String(decoding: buf[buf.startIndex..<headEnd.lowerBound], as: UTF8.self)
        var lines = head.components(separatedBy: "\r\n")
        let first = lines.removeFirst().split(separator: " ")
        guard first.count >= 2 else { return .bad }
        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let key = line[line.startIndex..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            headers[key] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let length = Int(headers["content-length"] ?? "0") ?? 0
        guard length >= 0, length < 64 << 20 else { return .bad }
        let bodyStart = headEnd.upperBound
        guard buf.endIndex - bodyStart >= length else { return .incomplete }
        let body = buf.subdata(in: bodyStart..<(bodyStart + length))
        return .request(method: String(first[0]), path: String(first[1]), headers: headers, body: body)
    }

    private func receive(_ conn: NWConnection, _ buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, isComplete, error in
            guard let self else {
                conn.cancel()
                return
            }
            var buf = buffer
            if let data { buf.append(data) }
            switch ControlServer.parse(buf) {
            case .incomplete:
                if isComplete || error != nil { conn.cancel() } else { self.receive(conn, buf) }
            case .bad:
                self.respond(conn, 400, ["error": "bad request"])
            case let .request(method, path, headers, body):
                self.route(conn, method, path, headers, body)
            }
        }
    }

    private func route(_ conn: NWConnection, _ method: String, _ path: String, _ headers: [String: String], _ body: Data) {
        guard method == "POST", path == "/control" else {
            respond(conn, 404, ["error": "not found"])
            return
        }
        // Browsers always send Origin; the engine never does. And the token must match.
        guard headers["origin"] == nil, !token.isEmpty, headers["x-jarvis-token"] == token else {
            respond(conn, 403, ["error": "forbidden"])
            return
        }
        guard let obj = try? JSONSerialization.jsonObject(with: body), let req = obj as? [String: Any] else {
            respond(conn, 400, ["error": "bad json"])
            return
        }
        let action = req["action"] as? String ?? ""
        if action == "status" {
            respond(conn, 200, hands.status())
            return
        }
        if AudioRoutes.handles(action) {
            audioQueue.async { [weak self] in
                guard let self else {
                    conn.cancel()
                    return
                }
                self.respond(conn, 200, AudioRoutes.perform(action, req))
            }
            return
        }
        workQueue.async { [weak self] in
            guard let self else {
                conn.cancel()
                return
            }
            self.respond(conn, 200, self.hands.perform(action, req))
        }
    }

    private func respond(_ conn: NWConnection, _ status: Int, _ obj: [String: Any]) {
        let payload: [String: Any] = JSONSerialization.isValidJSONObject(obj) ? obj : ["error": "internal: the result wasn't valid JSON"]
        let body = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
        let reason = status == 200 ? "OK" : "Error"
        var out = Data("HTTP/1.1 \(status) \(reason)\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8)
        out.append(body)
        conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
    }
}

// MARK: - Hands

final class Hands {
    /// The app's name as macOS shows it in System Settings ("Kairo").
    static let appName: String = (Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
        ?? (Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String) ?? "the assistant"
    private var elements: [AXUIElement] = []
    private let source = CGEventSource(stateID: .hidSystemState)

    init() {
        _ = AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 3.0)
    }

    /// Ask for Accessibility and Screen Recording up front, so they're granted before they're needed.
    static func requestPermissionsIfNeeded() {
        if !AXIsProcessTrusted() {
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
        }
        if !CGPreflightScreenCaptureAccess() {
            _ = CGRequestScreenCaptureAccess()
        }
    }

    func status() -> [String: Any] {
        ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()]
    }

    func perform(_ action: String, _ r: [String: Any]) -> [String: Any] {
        // Kai's own desktop (KaiDisplay.swift): looking, the pointer, the keys and opening things go there instead.
        if (r["display"] as? String) == "kai", let out = KaiHands.shared.perform(action, r) { return out }
        switch action {
        case "screenshot": return screenshot()
        case "click": return click(r)
        case "move": return move(r)
        case "drag": return drag(r)
        case "scroll": return scroll(r)
        case "type": return typeText(r)
        case "key": return pressKeys(r)
        case "ui": return ui(r)
        case "press": return press(r)
        case "setText": return setText(r)
        case "menu": return menu(r)
        case "applescript": return appleScript(r)
        case "open": return open(r)
        default: return ["error": "Unknown action: \(action)"]
        }
    }

    // MARK: helpers

    private func num(_ v: Any?) -> Double? { (v as? NSNumber)?.doubleValue }
    private func int(_ v: Any?) -> Int? { (v as? NSNumber)?.intValue }

    private func needAccessibility() -> [String: Any]? {
        if AXIsProcessTrusted() { return nil }
        _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
        return ["error": "\(Hands.appName) isn't allowed to use the mouse, keyboard and app controls yet. He needs to turn on \(Hands.appName) in System Settings → Privacy & Security → Accessibility."]
    }

    /// Screenshot pixels per screen point on the main display. Screenshots are at most 1280 wide and
    /// about 1.15 megapixels, the size Claude sees without further downscaling.
    static func imageScale() -> Double {
        let b = CGDisplayBounds(CGMainDisplayID())
        let w = max(1.0, Double(b.width))
        let h = max(1.0, Double(b.height))
        return min(1.0, 1280.0 / w, (1_150_000.0 / (w * h)).squareRoot())
    }

    private func screenPoint(_ x: Double, _ y: Double) -> CGPoint {
        let s = Hands.imageScale()
        return CGPoint(x: x / s, y: y / s)
    }

    private func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left, clickState: Int64 = 1) {
        guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button) else { return }
        e.setIntegerValueField(.mouseEventClickState, value: clickState)
        e.post(tap: .cghidEventTap)
    }

    private func key(_ code: CGKeyCode, _ flags: CGEventFlags) {
        for down in [true, false] {
            guard let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
            e.flags = flags
            e.post(tap: .cghidEventTap)
            usleep(8_000)
        }
    }

    // MARK: seeing

    private func screenshot() -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else {
            _ = CGRequestScreenCaptureAccess()
            return ["error": "\(Hands.appName) isn't allowed to see the screen yet. He needs to turn on \(Hands.appName) in System Settings → Privacy & Security → Screen & System Audio Recording, then choose Quit & Reopen."]
        }
        let file = NSTemporaryDirectory() + "jarvis-shot-\(UUID().uuidString).jpg"
        defer { try? FileManager.default.removeItem(atPath: file) }
        let res = Hands.run("/usr/sbin/screencapture", ["-x", "-m", "-t", "jpg", file], timeout: 15)
        guard res.status == 0,
              let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: file) as CFURL, nil),
              let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
            return ["error": "Couldn't capture the screen. \(res.err)".trimmingCharacters(in: .whitespacesAndNewlines)]
        }
        let b = CGDisplayBounds(CGMainDisplayID())
        let scale = Hands.imageScale()
        let w = max(1, Int((Double(b.width) * scale).rounded()))
        let h = max(1, Int((Double(b.height) * scale).rounded()))
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            return ["error": "Couldn't scale the screenshot."]
        }
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        guard let scaled = ctx.makeImage() else { return ["error": "Couldn't scale the screenshot."] }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
            return ["error": "Couldn't encode the screenshot."]
        }
        CGImageDestinationAddImage(dest, scaled, [kCGImageDestinationLossyCompressionQuality as String: 0.72] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return ["error": "Couldn't encode the screenshot."] }
        return ["image": (out as Data).base64EncodedString(), "mime": "image/jpeg", "width": w, "height": h]
    }

    // MARK: mouse

    private func click(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        guard let x = num(r["x"]), let y = num(r["y"]) else { return ["error": "x and y are required"] }
        let p = screenPoint(x, y)
        let right = (r["button"] as? String) == "right"
        let count = max(1, min(3, int(r["count"]) ?? 1))
        mouse(.mouseMoved, p)
        usleep(40_000)
        for i in 1...count {
            mouse(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, clickState: Int64(i))
            usleep(20_000)
            mouse(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, clickState: Int64(i))
            usleep(40_000)
        }
        return ["ok": true]
    }

    private func move(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        guard let x = num(r["x"]), let y = num(r["y"]) else { return ["error": "x and y are required"] }
        mouse(.mouseMoved, screenPoint(x, y))
        return ["ok": true]
    }

    private func drag(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        guard let x1 = num(r["x1"]), let y1 = num(r["y1"]), let x2 = num(r["x2"]), let y2 = num(r["y2"]) else {
            return ["error": "x1, y1, x2 and y2 are required"]
        }
        let a = screenPoint(x1, y1)
        let b = screenPoint(x2, y2)
        mouse(.mouseMoved, a)
        usleep(50_000)
        mouse(.leftMouseDown, a)
        usleep(90_000)
        let steps = 24
        for i in 1...steps {
            let t = Double(i) / Double(steps)
            mouse(.leftMouseDragged, CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t))
            usleep(14_000)
        }
        usleep(90_000)
        mouse(.leftMouseUp, b)
        return ["ok": true]
    }

    private func scroll(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        if let x = num(r["x"]), let y = num(r["y"]) {
            mouse(.mouseMoved, screenPoint(x, y))
            usleep(40_000)
        }
        var dy = max(-300, min(300, Int((num(r["dy"]) ?? 0).rounded())))
        var dx = max(-300, min(300, Int((num(r["dx"]) ?? 0).rounded())))
        while dy != 0 || dx != 0 {
            let sy = max(-5, min(5, dy))
            let sx = max(-5, min(5, dx))
            // Positive wheel values scroll up/left, so flip: positive dy means "down".
            if let e = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: Int32(-sy), wheel2: Int32(-sx), wheel3: 0) {
                e.post(tap: .cghidEventTap)
            }
            dy -= sy
            dx -= sx
            usleep(12_000)
        }
        return ["ok": true]
    }

    // MARK: keyboard

    private func typeText(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        guard let text = r["text"] as? String else { return ["error": "text is required"] }
        for ch in text {
            if ch.isNewline {
                key(36, [])
                continue
            }
            if ch == "\t" {
                key(48, [])
                continue
            }
            let units = Array(String(ch).utf16)
            for down in [true, false] {
                guard let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                e.flags = []
                e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                e.post(tap: .cghidEventTap)
            }
            usleep(6_000)
        }
        return ["ok": true]
    }

    private static let keyCodes: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
        "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
        "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34,
        "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
        ".": 47, "`": 50,
        "return": 36, "enter": 36, "tab": 48, "space": 49, "spacebar": 49, "delete": 51, "backspace": 51,
        "escape": 53, "esc": 53, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101,
        "f10": 109, "f11": 103, "f12": 111,
    ]

    /// "cmd+shift+t", "return", "down down return" (space-separated combos are pressed in turn).
    private func pressKeys(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        guard let spec = r["keys"] as? String, !spec.trimmingCharacters(in: .whitespaces).isEmpty else { return ["error": "keys is required"] }
        let normalized = spec.lowercased().replacingOccurrences(of: #"\s*\+\s*"#, with: "+", options: .regularExpression)
        for combo in normalized.split(separator: " ") {
            var flags: CGEventFlags = []
            var name = ""
            for part in combo.split(separator: "+").map({ String($0) }) {
                switch part {
                case "cmd", "command", "⌘", "meta", "super": flags.insert(.maskCommand)
                case "shift", "⇧": flags.insert(.maskShift)
                case "alt", "opt", "option", "⌥": flags.insert(.maskAlternate)
                case "ctrl", "control", "⌃": flags.insert(.maskControl)
                case "fn": flags.insert(.maskSecondaryFn)
                default: name = part
                }
            }
            guard let code = Hands.keyCodes[name] else { return ["error": "I don't know the key \"\(name)\" (in \"\(spec)\")."] }
            key(code, flags)
            usleep(60_000)
        }
        return ["ok": true]
    }

    // MARK: app controls (Accessibility)

    private static let controls: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXComboBox",
        "AXMenuButton", "AXLink", "AXSlider", "AXIncrementor", "AXDisclosureTriangle", "AXTab", "AXRow", "AXCell",
        "AXColorWell", "AXDateField", "AXMenuItem", "AXSwitch",
    ]
    /// Controls whose children are just their own parts; no need to look inside.
    private static let leaves: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXComboBox",
        "AXMenuButton", "AXLink", "AXSlider", "AXIncrementor", "AXDisclosureTriangle", "AXStaticText", "AXImage",
        "AXColorWell", "AXDateField", "AXMenuItem", "AXSwitch",
    ]

    private func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success else { return nil }
        return value
    }

    private func element(_ el: AXUIElement, _ name: String) -> AXUIElement? {
        guard let v = attr(el, name), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
        return (v as! AXUIElement)
    }

    private func children(_ el: AXUIElement) -> [AXUIElement] {
        (attr(el, "AXChildren") as? [AXUIElement]) ?? []
    }

    private func frame(_ el: AXUIElement) -> CGRect? {
        guard let pv = attr(el, "AXPosition"), let sv = attr(el, "AXSize"),
              CFGetTypeID(pv) == AXValueGetTypeID(), CFGetTypeID(sv) == AXValueGetTypeID() else { return nil }
        var p = CGPoint.zero
        var s = CGSize.zero
        guard AXValueGetValue(pv as! AXValue, .cgPoint, &p), AXValueGetValue(sv as! AXValue, .cgSize, &s) else { return nil }
        return CGRect(origin: p, size: s)
    }

    private func text(_ el: AXUIElement, _ name: String) -> String? {
        guard let s = attr(el, name) as? String, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return s
    }

    private static func oneLine(_ s: String, _ limit: Int) -> String {
        let t = s.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        return t.count <= limit ? t : String(t.prefix(limit)) + "…"
    }

    private static func roleName(_ role: String, _ subrole: String?) -> String {
        if let s = subrole, ["AXSearchField", "AXSecureTextField", "AXSwitch", "AXToggle", "AXTabButton", "AXCloseButton", "AXMinimizeButton", "AXFullScreenButton"].contains(s) {
            return String(s.dropFirst(2)).lowercased()
        }
        return String(role.dropFirst(2)).lowercased()
    }

    /// The words a person would use for a control: its title, description, placeholder, or the text inside it.
    private func label(_ el: AXUIElement, role: String) -> String {
        for name in ["AXTitle", "AXDescription", "AXPlaceholderValue"] {
            if let s = text(el, name) { return s }
        }
        if role == "AXStaticText", let s = text(el, "AXValue") { return s }
        if let t = element(el, "AXTitleUIElement"), let s = text(t, "AXValue") ?? text(t, "AXTitle") { return s }
        var queue: [(AXUIElement, Int)] = children(el).prefix(6).map { ($0, 1) }
        var looked = 0
        while !queue.isEmpty, looked < 14 {
            let (k, depth) = queue.removeFirst()
            looked += 1
            if let s = text(k, "AXValue") ?? text(k, "AXTitle") ?? text(k, "AXDescription") { return s }
            if depth < 3 { queue.append(contentsOf: children(k).prefix(4).map { ($0, depth + 1) }) }
        }
        return text(el, "AXHelp") ?? ""
    }

    struct AppRef {
        let pid: pid_t
        let name: String
    }

    static func findApp(_ name: String) -> AppRef? {
        let lookup = { () -> AppRef? in
            let ws = NSWorkspace.shared
            if name.isEmpty {
                guard let a = ws.frontmostApplication else { return nil }
                return AppRef(pid: a.processIdentifier, name: a.localizedName ?? "the app")
            }
            let n = name.lowercased()
            let apps = ws.runningApplications.filter { $0.activationPolicy != .prohibited }
            let hit = apps.first { ($0.localizedName ?? "").lowercased() == n || ($0.bundleIdentifier ?? "").lowercased() == n }
                ?? apps.first { ($0.localizedName ?? "").lowercased().hasPrefix(n) }
                ?? apps.first { ($0.localizedName ?? "").lowercased().contains(n) }
            return hit.map { AppRef(pid: $0.processIdentifier, name: $0.localizedName ?? name) }
        }
        return Thread.isMainThread ? lookup() : DispatchQueue.main.sync(execute: lookup)
    }

    private func appElement(_ name: String) -> (AppRef, AXUIElement)? {
        guard let target = Hands.findApp(name) else { return nil }
        let app = AXUIElementCreateApplication(target.pid)
        _ = AXUIElementSetMessagingTimeout(app, 3.0)
        return (target, app)
    }

    private func ui(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        let name = ((r["app"] as? String) ?? "").trimmingCharacters(in: .whitespaces)
        let includeText = (r["includeText"] as? Bool) ?? false
        let limit = max(20, min(400, int(r["max"]) ?? 150))
        guard let (target, app) = appElement(name) else {
            return ["error": name.isEmpty ? "I can't tell which app is in front." : "\(name) isn't running."]
        }
        // Chrome and Electron apps only build their accessibility tree when an assistant asks for it.
        _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        var window = element(app, "AXFocusedWindow") ?? element(app, "AXMainWindow")
        if window == nil { window = (attr(app, "AXWindows") as? [AXUIElement])?.first }
        guard let root = window else { return ["error": "\(target.name) has no open window."] }
        let windowTitle = text(root, "AXTitle") ?? ""
        let windowFrame = frame(root)
        // On Kai's desktop: its screen, and positions in its screenshots.
        let onKai = (r["display"] as? String) == "kai" && KaiDisplay.shared.isReady
        let screen = onKai ? KaiDisplay.shared.bounds : CGDisplayBounds(CGMainDisplayID())
        let focused = element(app, "AXFocusedUIElement")
        let scale = onKai ? KaiDisplay.shared.imageScale : Hands.imageScale()

        var found: [AXUIElement] = []
        var lines: [String] = []
        var stack: [(AXUIElement, Int)] = [(root, 0)]
        var visited = 0
        let deadline = Date().addingTimeInterval(6)
        while !stack.isEmpty, visited < 4000, found.count < limit, Date() < deadline {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = (attr(el, "AXRole") as? String) ?? ""
            if Hands.controls.contains(role) || (includeText && role == "AXStaticText"),
               let f = frame(el), f.width >= 2, f.height >= 2, f.intersects(screen),
               windowFrame.map({ $0.intersects(f) }) ?? true {
                var line = "[\(found.count)] \(Hands.roleName(role, attr(el, "AXSubrole") as? String))"
                let words = label(el, role: role)
                if !words.isEmpty { line += " \"\(Hands.oneLine(words, 80))\"" }
                if ["AXTextField", "AXTextArea", "AXComboBox"].contains(role), let v = text(el, "AXValue"), v != words {
                    line += " = \"\(Hands.oneLine(v, 60))\""
                }
                if ["AXCheckBox", "AXRadioButton", "AXSwitch"].contains(role), let v = attr(el, "AXValue") as? NSNumber {
                    line += v.intValue == 1 ? " [on]" : " [off]"
                }
                if let enabled = attr(el, "AXEnabled") as? Bool, !enabled { line += " (disabled)" }
                if let focused, CFEqual(focused, el) { line += " (focused)" }
                line += " @ \(Int((Double(f.midX - screen.minX) * scale).rounded())),\(Int((Double(f.midY - screen.minY) * scale).rounded()))"
                found.append(el)
                lines.append(line)
            }
            if depth < 80, !Hands.leaves.contains(role) {
                for k in children(el).reversed() { stack.append((k, depth + 1)) }
            }
        }
        elements = found
        var result: [String: Any] = ["app": target.name, "window": windowTitle, "elements": lines.joined(separator: "\n"), "count": found.count]
        if found.count >= limit { result["note"] = "Showing the first \(limit)." }
        return result
    }

    private func element(at index: Any?) -> AXUIElement? {
        guard let i = int(index), i >= 0, i < elements.count else { return nil }
        return elements[i]
    }

    private func press(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        guard let el = element(at: r["index"]) else { return ["error": "No control with that number. Call ui_elements again."] }
        let err = AXUIElementPerformAction(el, "AXPress" as CFString)
        if err == .success { return ["ok": true, "how": "pressed"] }
        if err == .invalidUIElement { return ["error": "That control is gone (the window changed). Call ui_elements again."] }
        // Rows, cells and custom views often don't support AXPress: click their middle instead.
        guard let f = frame(el) else { return ["error": "Couldn't press it (accessibility error \(err.rawValue))."] }
        let p = CGPoint(x: f.midX, y: f.midY)
        // On Kai's desktop the pointer is borrowed and given back.
        if KaiDisplay.shared.contains(p) {
            var out = KaiHands.shared.clickGlobal(p)
            if out["ok"] != nil { out["how"] = "clicked" }
            return out
        }
        mouse(.mouseMoved, p)
        usleep(40_000)
        mouse(.leftMouseDown, p)
        usleep(20_000)
        mouse(.leftMouseUp, p)
        return ["ok": true, "how": "clicked"]
    }

    private func setText(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        guard let el = element(at: r["index"]) else { return ["error": "No control with that number. Call ui_elements again."] }
        guard let value = r["text"] as? String else { return ["error": "text is required"] }
        _ = AXUIElementSetAttributeValue(el, "AXFocused" as CFString, kCFBooleanTrue)
        if AXUIElementSetAttributeValue(el, "AXValue" as CFString, value as CFString) == .success,
           (attr(el, "AXValue") as? String) == value {
            return ["ok": true]
        }
        // Some fields (many web forms) ignore AXValue: click in, select all, and type.
        if let f = frame(el), KaiDisplay.shared.contains(CGPoint(x: f.midX, y: f.midY)) {
            let clicked = KaiHands.shared.clickGlobal(CGPoint(x: f.midX, y: f.midY))
            if clicked["error"] != nil { return clicked }
            let all = KaiHands.shared.perform("key", ["keys": "cmd+a"]) ?? [:]
            if all["error"] != nil { return all }
            return KaiHands.shared.perform("type", ["text": value]) ?? ["error": "Couldn't type there."]
        }
        if let f = frame(el) {
            let p = CGPoint(x: f.midX, y: f.midY)
            mouse(.leftMouseDown, p)
            usleep(20_000)
            mouse(.leftMouseUp, p)
            usleep(80_000)
        }
        key(0, .maskCommand)
        usleep(60_000)
        return typeText(["text": value])
    }

    // MARK: menus

    private func title(_ el: AXUIElement) -> String { (attr(el, "AXTitle") as? String) ?? "" }

    private func menuItems(_ el: AXUIElement) -> [AXUIElement] {
        let kids = children(el)
        if kids.count == 1, (attr(kids[0], "AXRole") as? String) == "AXMenu" { return children(kids[0]) }
        return kids
    }

    private static func normalize(_ s: String) -> String {
        s.lowercased().replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "").trimmingCharacters(in: .whitespaces)
    }

    private func shortcut(_ el: AXUIElement) -> String? {
        guard let ch = attr(el, "AXMenuItemCmdChar") as? String, !ch.isEmpty else { return nil }
        let mods = (attr(el, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 0
        var s = ""
        if mods & 4 != 0 { s += "⌃" }
        if mods & 2 != 0 { s += "⌥" }
        if mods & 1 != 0 { s += "⇧" }
        if mods & 8 == 0 { s += "⌘" }
        return s + ch
    }

    private func menu(_ r: [String: Any]) -> [String: Any] {
        if let denied = needAccessibility() { return denied }
        let name = ((r["app"] as? String) ?? "").trimmingCharacters(in: .whitespaces)
        guard let (target, app) = appElement(name) else {
            return ["error": name.isEmpty ? "I can't tell which app is in front." : "\(name) isn't running."]
        }
        guard let bar = element(app, "AXMenuBar") else { return ["error": "I can't read \(target.name)'s menus."] }
        let wanted = ((r["path"] as? String) ?? "").components(separatedBy: ">")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        let clicking = (r["click"] as? Bool) ?? false
        var node = bar
        var trail: [String] = []
        for want in wanted {
            let items = menuItems(node).map { ($0, title($0)) }.filter { !$0.1.isEmpty }
            let w = Hands.normalize(want)
            guard let hit = items.first(where: { Hands.normalize($0.1) == w })
                ?? items.first(where: { Hands.normalize($0.1).hasPrefix(w) })
                ?? items.first(where: { Hands.normalize($0.1).contains(w) }) else {
                let place = trail.isEmpty ? "the menu bar" : trail.joined(separator: " > ")
                let options = items.map { $0.1 }.prefix(40).joined(separator: ", ")
                return ["error": "There's no \"\(want)\" in \(place). It has: \(options)"]
            }
            trail.append(hit.1)
            node = hit.0
        }
        let path = trail.joined(separator: " > ")
        if clicking {
            guard !trail.isEmpty else { return ["error": "Say which menu item, e.g. File > Export as PDF…"] }
            if let enabled = attr(node, "AXEnabled") as? Bool, !enabled { return ["error": "\(path) is greyed out right now."] }
            let err = AXUIElementPerformAction(node, "AXPress" as CFString)
            return err == .success ? ["clicked": path] : ["error": "Couldn't choose \(path) (accessibility error \(err.rawValue))."]
        }
        var lines: [String] = []
        for item in menuItems(node).prefix(100) {
            let t = title(item)
            if t.isEmpty { continue }
            var line = t
            if let k = shortcut(item) { line += "  \(k)" }
            if let enabled = attr(item, "AXEnabled") as? Bool, !enabled { line += "  (greyed out)" }
            if !trail.isEmpty, !menuItems(item).isEmpty { line += "  ›" }
            lines.append(line)
        }
        return ["app": target.name, "path": path, "items": lines.joined(separator: "\n")]
    }

    // MARK: AppleScript and opening things

    private func appleScript(_ r: [String: Any]) -> [String: Any] {
        guard let script = r["script"] as? String, !script.isEmpty else { return ["error": "script is required"] }
        let js = (r["language"] as? String) == "javascript"
        let timeout = max(5, min(600, num(r["timeout"]) ?? 60))
        let res = Hands.run("/usr/bin/osascript", js ? ["-l", "JavaScript"] : [], input: script, timeout: timeout)
        if res.timedOut { return ["error": "The script took longer than \(Int(timeout)) seconds, so I stopped it."] }
        if res.status != 0 {
            var msg = res.err.trimmingCharacters(in: .whitespacesAndNewlines)
            if msg.contains("-1743") || msg.localizedCaseInsensitiveContains("not authorized to send apple events") {
                msg += " (macOS blocked \(Hands.appName) from controlling that app. He can allow it in System Settings → Privacy & Security → Automation → \(Hands.appName).)"
            } else if msg.contains("-25211") || msg.contains("-1719") || msg.localizedCaseInsensitiveContains("assistive access") {
                msg += " (\(Hands.appName) needs Accessibility: System Settings → Privacy & Security → Accessibility → \(Hands.appName).)"
            }
            return ["error": msg.isEmpty ? "The script failed (exit \(res.status))." : msg]
        }
        var out = res.out
        while out.hasSuffix("\n") { out.removeLast() }
        return ["output": out]
    }

    private func open(_ r: [String: Any]) -> [String: Any] {
        let app = ((r["app"] as? String) ?? "").trimmingCharacters(in: .whitespaces)
        let target = ((r["target"] as? String) ?? "").trimmingCharacters(in: .whitespaces)
        var args: [String] = []
        if !app.isEmpty { args += ["-a", app] }
        if !target.isEmpty { args.append((target as NSString).expandingTildeInPath) }
        guard !args.isEmpty else { return ["error": "Give an app or something to open."] }
        let res = Hands.run("/usr/bin/open", args, timeout: 20)
        if res.status != 0 {
            let msg = res.err.trimmingCharacters(in: .whitespacesAndNewlines)
            return ["error": msg.isEmpty ? "Couldn't open it." : msg]
        }
        return ["ok": true]
    }

    struct Output {
        var status: Int32
        var out: String
        var err: String
        var timedOut: Bool
    }

    /// Run a program with a time limit. Output goes through temp files, so big outputs can't block.
    static func run(_ path: String, _ args: [String], input: String? = nil, timeout: Double) -> Output {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        let fm = FileManager.default
        let id = UUID().uuidString
        let outURL = fm.temporaryDirectory.appendingPathComponent("jarvis-\(id).out")
        let errURL = fm.temporaryDirectory.appendingPathComponent("jarvis-\(id).err")
        _ = fm.createFile(atPath: outURL.path, contents: nil)
        _ = fm.createFile(atPath: errURL.path, contents: nil)
        defer {
            try? fm.removeItem(at: outURL)
            try? fm.removeItem(at: errURL)
        }
        guard let outHandle = try? FileHandle(forWritingTo: outURL), let errHandle = try? FileHandle(forWritingTo: errURL) else {
            return Output(status: -1, out: "", err: "Couldn't create temporary files.", timedOut: false)
        }
        defer {
            try? outHandle.close()
            try? errHandle.close()
        }
        p.standardOutput = outHandle
        p.standardError = errHandle
        let inPipe = Pipe()
        if input == nil { p.standardInput = FileHandle.nullDevice } else { p.standardInput = inPipe }
        do {
            try p.run()
        } catch {
            return Output(status: -1, out: "", err: error.localizedDescription, timedOut: false)
        }
        if let input {
            try? inPipe.fileHandleForWriting.write(contentsOf: Data(input.utf8))
            try? inPipe.fileHandleForWriting.close()
        }
        let deadline = Date().addingTimeInterval(timeout)
        while p.isRunning, Date() < deadline { usleep(20_000) }
        var timedOut = false
        if p.isRunning {
            timedOut = true
            p.terminate()
            let hard = Date().addingTimeInterval(1.5)
            while p.isRunning, Date() < hard { usleep(20_000) }
            if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        }
        p.waitUntilExit()
        let out = (try? String(contentsOf: outURL, encoding: .utf8)) ?? ""
        let err = (try? String(contentsOf: errURL, encoding: .utf8)) ?? ""
        return Output(status: p.terminationStatus, out: out, err: err, timedOut: timedOut)
    }
}
