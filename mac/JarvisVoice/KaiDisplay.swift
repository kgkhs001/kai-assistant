// Kai's own desktop, part one: a screen of its own. macOS is told there's a second monitor (a virtual display, the
// way DeskPad and BetterDisplay make one), so Kai can open apps, arrange windows and work in them there while his
// screen stays his. Nobody looks at that monitor directly: KaiSpace.swift shows it, live, on a desktop of its own
// that he swipes to like any other.
//
// The virtual display API is private (CoreGraphics' CGVirtualDisplay classes). It's reached through the Objective-C
// runtime by name, so if a macOS update moves it, this just says so and Kai's desktop is off; nothing else breaks.
//
// There's one mouse and one keyboard on a Mac. So:
//   - his pointer can't wander onto Kai's screen: it's put back on his as soon as it crosses over;
//   - Kai prefers the app controls (Accessibility: press, set text, menus) and scripts, which need neither;
//   - when it does need the real pointer or keys, it waits for him to pause, borrows them for a moment, and puts the
//     pointer and the app he was in back where they were (KaiHands, below).

import AppKit
import CoreImage
import CoreMedia
import ObjectiveC
import ScreenCaptureKit

final class KaiDisplay: NSObject, SCStreamOutput, SCStreamDelegate {
    static let shared = KaiDisplay()
    /// Its size in points (and pixels: it isn't Retina, which keeps it light on an 8 GB Mac).
    static let width = 1920
    static let height = 1200

    /// The CGVirtualDisplay object. The display lasts exactly as long as this does.
    private var display: AnyObject?
    private(set) var displayID: CGDirectDisplayID = 0
    private(set) var problem: String?

    private var stream: SCStream?
    private var starting = false
    private let frameQueue = DispatchQueue(label: "kai.display.frames")
    private let lock = NSLock()
    private var lastFrame: CVPixelBuffer?
    private var live = false
    /// New frames, on the frame queue: KaiSpace puts them on its screen.
    var onFrame: ((CVPixelBuffer) -> Void)?

    /// Set while Kai itself is moving the pointer over there, so the guard doesn't pull it back mid-click.
    var driving = false
    private var guardMonitors: [Any] = []
    private let ci = CIContext(options: [.useSoftwareRenderer: false])

    /// Where Kai's screen is, in the global top-left coordinates CGEvent uses.
    var bounds: CGRect { displayID == 0 ? .zero : CGDisplayBounds(displayID) }
    var isReady: Bool { displayID != 0 && display != nil }

    func contains(_ p: CGPoint) -> Bool { isReady && bounds.contains(p) }

    /// Screenshot pixels per point on Kai's screen: at most 1280 wide and about 1.15 megapixels, like the main screen's.
    var imageScale: Double {
        let w = Double(KaiDisplay.width), h = Double(KaiDisplay.height)
        return min(1.0, 1280.0 / w, (1_150_000.0 / (w * h)).squareRoot())
    }

    // MARK: making the display

    /// Make the display if there isn't one. Call from any thread; the work happens on the main thread.
    @discardableResult
    func ensure() -> Bool {
        if isReady { return true }
        if Thread.isMainThread { return make() }
        return DispatchQueue.main.sync { make() }
    }

    private func make() -> Bool {
        if isReady { return true }
        guard KaiSpace.enabled else {
            problem = "Kai's own desktop is switched off."
            return false
        }
        guard let descClass = NSClassFromString("CGVirtualDisplayDescriptor") as? NSObject.Type,
              let settingsClass = NSClassFromString("CGVirtualDisplaySettings") as? NSObject.Type,
              let modeClass: AnyClass = NSClassFromString("CGVirtualDisplayMode"),
              let displayClass: AnyClass = NSClassFromString("CGVirtualDisplay") else {
            problem = "This version of macOS doesn't offer virtual displays, so Kai can't have a desktop of its own."
            return false
        }
        let alloc = NSSelectorFromString("alloc")

        let desc = descClass.init()
        desc.setValue("Kai", forKey: "name")
        desc.setValue(KaiDisplay.width, forKey: "maxPixelsWide")
        desc.setValue(KaiDisplay.height, forKey: "maxPixelsHigh")
        desc.setValue(NSValue(size: NSSize(width: 518, height: 324)), forKey: "sizeInMillimeters")
        desc.setValue(0x4B41, forKey: "vendorID")
        desc.setValue(0x4931, forKey: "productID")
        desc.setValue(1, forKey: "serialNum")
        desc.setValue(DispatchQueue.main, forKey: "queue")

        // -[CGVirtualDisplay initWithDescriptor:]
        let initSel = NSSelectorFromString("initWithDescriptor:")
        guard let blank = (displayClass as AnyObject).perform(alloc)?.takeUnretainedValue(),
              let made = blank.perform(initSel, with: desc)?.takeUnretainedValue() else {
            problem = "macOS wouldn't make a virtual display."
            return false
        }

        // -[CGVirtualDisplayMode initWithWidth:height:refreshRate:]: plain numbers, so through its function pointer.
        typealias ModeInit = @convention(c) (AnyObject, Selector, UInt, UInt, Double) -> Unmanaged<AnyObject>?
        let modeSel = NSSelectorFromString("initWithWidth:height:refreshRate:")
        guard let modeMethod = class_getInstanceMethod(modeClass, modeSel),
              let modeBlank = (modeClass as AnyObject).perform(alloc)?.takeUnretainedValue(),
              let mode = unsafeBitCast(method_getImplementation(modeMethod), to: ModeInit.self)(modeBlank, modeSel, UInt(KaiDisplay.width), UInt(KaiDisplay.height), 60)?.takeUnretainedValue() else {
            problem = "macOS wouldn't set up a mode for the virtual display."
            return false
        }
        let settings = settingsClass.init()
        settings.setValue([mode], forKey: "modes")
        settings.setValue(0, forKey: "hiDPI")

        // -[CGVirtualDisplay applySettings:] returns a BOOL.
        typealias Apply = @convention(c) (AnyObject, Selector, AnyObject) -> Bool
        let applySel = NSSelectorFromString("applySettings:")
        guard let applyMethod = class_getInstanceMethod(displayClass, applySel),
              unsafeBitCast(method_getImplementation(applyMethod), to: Apply.self)(made, applySel, settings) else {
            problem = "macOS wouldn't turn the virtual display on."
            return false
        }
        guard let id = ((made as? NSObject)?.value(forKey: "displayID") as? NSNumber)?.uint32Value, id != 0 else {
            problem = "The virtual display came up without a number."
            return false
        }
        display = made
        displayID = id
        problem = nil
        place()
        MainActor.assumeIsolated { guardPointer() }
        VoiceEvents.log("kai_display", ["id": Int(id)])
        startStream()
        return true
    }

    /// Off to the lower left of his screen, touching it only at a corner, so there's no edge for his pointer to cross.
    private func place() {
        let main = CGDisplayBounds(CGMainDisplayID())
        var config: CGDisplayConfigRef?
        guard CGBeginDisplayConfiguration(&config) == .success, let config else { return }
        CGConfigureDisplayOrigin(config, displayID, Int32(main.minX) - Int32(KaiDisplay.width), Int32(main.maxY))
        if CGCompleteDisplayConfiguration(config, .forSession) != .success { CGCancelDisplayConfiguration(config) }
    }

    /// If macOS put the display against an edge anyway, his pointer is sent straight back when it crosses over.
    @MainActor
    private func guardPointer() {
        guard guardMonitors.isEmpty else { return }
        let check: (NSEvent) -> Void = { [weak self] _ in
            guard let self, !self.driving, self.isReady, let here = CGEvent(source: nil)?.location, self.bounds.contains(here) else { return }
            let main = CGDisplayBounds(CGMainDisplayID())
            let back = CGPoint(x: min(max(here.x, main.minX + 2), main.maxX - 2), y: min(max(here.y, main.minY + 2), main.maxY - 2))
            CGWarpMouseCursorPosition(back)
            CGAssociateMouseAndMouseCursorPosition(1)
        }
        let kinds: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged, .rightMouseDragged]
        if let g = NSEvent.addGlobalMonitorForEvents(matching: kinds, handler: check) { guardMonitors.append(g) }
        if let l = NSEvent.addLocalMonitorForEvents(matching: kinds, handler: { e in check(e); return e }) { guardMonitors.append(l) }
    }

    // MARK: watching it

    /// Fast while he's looking at Kai's desktop, a few frames a second otherwise (enough for Kai's own screenshots).
    func setLive(_ on: Bool) {
        live = on
        guard let stream else { return }
        stream.updateConfiguration(configuration()) { _ in }
    }

    private func configuration() -> SCStreamConfiguration {
        let c = SCStreamConfiguration()
        c.width = KaiDisplay.width
        c.height = KaiDisplay.height
        c.minimumFrameInterval = CMTime(value: 1, timescale: live ? 30 : 4)
        c.queueDepth = 6
        c.showsCursor = true
        c.pixelFormat = kCVPixelFormatType_32BGRA
        return c
    }

    private func startStream(attempt: Int = 0) {
        guard isReady, stream == nil, !starting else { return }
        starting = true
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [weak self] content, _ in
            guard let self else { return }
            DispatchQueue.main.async {
                self.starting = false
                guard self.stream == nil else { return }
                guard let d = content?.displays.first(where: { $0.displayID == self.displayID }) else {
                    // A new display can take a moment to be listed (or Screen Recording isn't allowed yet).
                    if attempt < 20 { DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self.startStream(attempt: attempt + 1) } }
                    return
                }
                let s = SCStream(filter: SCContentFilter(display: d, excludingWindows: []), configuration: self.configuration(), delegate: self)
                do {
                    try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.frameQueue)
                } catch {
                    self.problem = "Couldn't watch Kai's screen: \(error.localizedDescription)"
                    return
                }
                self.stream = s
                s.startCapture { err in
                    guard let err else { return }
                    DispatchQueue.main.async {
                        self.stream = nil
                        self.problem = "Couldn't watch Kai's screen: \(err.localizedDescription)"
                        if attempt < 20 { DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.startStream(attempt: attempt + 1) } }
                    }
                }
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid, let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        // Only frames with something new in them (idle frames carry no picture).
        if let infos = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let raw = infos.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw), status != .complete {
            return
        }
        lock.lock()
        lastFrame = pixels
        lock.unlock()
        onFrame?(pixels)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        DispatchQueue.main.async {
            self.stream = nil
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.startStream() }
        }
    }

    /// What's on Kai's screen now. Waits up to a few seconds for the first picture after the display is made.
    func picture(wait: Double = 4) -> CGImage? {
        let until = Date().addingTimeInterval(wait)
        repeat {
            lock.lock()
            let pixels = lastFrame
            lock.unlock()
            if let pixels {
                let image = CIImage(cvPixelBuffer: pixels)
                return ci.createCGImage(image, from: image.extent)
            }
            if Thread.isMainThread { break }
            usleep(150_000)
        } while Date() < until
        return nil
    }
}

// MARK: - Kai's hands on its own screen

/// The screen actions (look, click, type, scroll, drag, open) aimed at Kai's screen. Hands.perform sends anything with
/// display: "kai" here first; what isn't handled here (app controls, menus, scripts) goes on to Hands as usual.
final class KaiHands {
    static let shared = KaiHands()
    private let source = CGEventSource(stateID: .hidSystemState)
    /// When he last touched the mouse or keyboard (Kai's own events don't count).
    private var lastHuman = Date.distantPast
    private var quietUntil = Date.distantPast
    private var monitors: [Any] = []
    /// The app Kai is working in over there: where its typing goes.
    private var workingPid: pid_t?

    /// Start noticing his own input (from the main thread, at launch).
    @MainActor
    func start() {
        guard monitors.isEmpty else { return }
        let kinds: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDown, .rightMouseDown, .leftMouseDragged, .scrollWheel, .keyDown, .flagsChanged]
        if let g = NSEvent.addGlobalMonitorForEvents(matching: kinds, handler: { [weak self] _ in self?.noteHuman() }) { monitors.append(g) }
        if let l = NSEvent.addLocalMonitorForEvents(matching: kinds, handler: { [weak self] e in self?.noteHuman(); return e }) { monitors.append(l) }
    }

    private func noteHuman() {
        if Date() < quietUntil { return }
        lastHuman = Date()
    }

    func perform(_ action: String, _ r: [String: Any]) -> [String: Any]? {
        switch action {
        case "screenshot", "click", "move", "drag", "scroll", "type", "key", "open", "kaiStatus", "kaiArrange", "kaiShow":
            break
        default:
            return nil
        }
        // Kai's own desktop is off (KaiSpace.enabled): no virtual screen is made, and nothing opens there.
        guard KaiSpace.enabled else { return ["error": "Kai's own desktop is switched off. Work without a screen: the command line, scripts, the headless browser."] }
        guard KaiDisplay.shared.ensure() else { return ["error": KaiDisplay.shared.problem ?? "Kai's desktop isn't available."] }
        // Kai's desktop exists the moment Kai starts working there, so he can swipe over and watch. "kaiShow" takes him.
        let bring = action == "kaiShow"
        DispatchQueue.main.async { MainActor.assumeIsolated { _ = KaiSpace.shared.open(bringForward: bring) } }
        if bring { return ["ok": true] }
        switch action {
        case "screenshot": return screenshot()
        case "click": return click(r)
        case "move": return ["ok": true, "note": "There's no hovering on Kai's desktop without taking his pointer; click instead."]
        case "drag": return drag(r)
        case "scroll": return scroll(r)
        case "type": return typeText(r)
        case "key": return keys(r)
        case "open": return open(r)
        case "kaiArrange": return arrange(r)
        default: return status()
        }
    }

    private func num(_ v: Any?) -> Double? { (v as? NSNumber)?.doubleValue }
    private func int(_ v: Any?) -> Int? { (v as? NSNumber)?.intValue }

    private func status() -> [String: Any] {
        let b = KaiDisplay.shared.bounds
        return ["ready": KaiDisplay.shared.isReady, "x": Int(b.minX), "y": Int(b.minY), "width": Int(b.width), "height": Int(b.height)]
    }

    /// Screenshot pixels on Kai's screen → a point in global coordinates.
    private func point(_ x: Double, _ y: Double) -> CGPoint {
        let b = KaiDisplay.shared.bounds
        let s = KaiDisplay.shared.imageScale
        return CGPoint(x: b.minX + min(max(x / s, 0), Double(b.width) - 1), y: b.minY + min(max(y / s, 0), Double(b.height) - 1))
    }

    // MARK: seeing

    private func screenshot() -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else {
            return ["error": "Kai isn't allowed to see screens yet: System Settings → Privacy & Security → Screen & System Audio Recording."]
        }
        guard let image = KaiDisplay.shared.picture() else {
            return ["error": "Kai's screen hasn't sent a picture yet. Try again in a moment."]
        }
        let s = KaiDisplay.shared.imageScale
        let w = max(1, Int((Double(KaiDisplay.width) * s).rounded()))
        let h = max(1, Int((Double(KaiDisplay.height) * s).rounded()))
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

    // MARK: borrowing the pointer and keys

    /// Wait until he's let go of the mouse and keyboard for a couple of seconds (at most `max` seconds).
    private func waitForPause(max: Double = 20) -> Bool {
        let until = Date().addingTimeInterval(max)
        while Date().timeIntervalSince(lastHuman) < 1.8 {
            if Date() > until { return false }
            usleep(200_000)
        }
        return true
    }

    private static let busy: [String: Any] = ["error": "He's using the mouse and keyboard right now. Use the app controls instead (desktop_controls, then desktop_press or desktop_set_text: they don't need them), or try again in a moment."]

    private func frontmost() -> NSRunningApplication? {
        Thread.isMainThread ? NSWorkspace.shared.frontmostApplication : DispatchQueue.main.sync { NSWorkspace.shared.frontmostApplication }
    }

    private func activate(_ pid: pid_t) {
        let go = { _ = NSRunningApplication(processIdentifier: pid)?.activate(options: []) }
        if Thread.isMainThread { go() } else { DispatchQueue.main.sync(execute: go) }
    }

    /// The app whose window is on top at this point of Kai's screen.
    private func owner(at p: CGPoint) -> pid_t? {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
        for w in list {
            guard (w[kCGWindowLayer as String] as? Int) == 0,
                  let b = w[kCGWindowBounds as String] as? NSDictionary,
                  let r = CGRect(dictionaryRepresentation: b), r.contains(p),
                  let pid = w[kCGWindowOwnerPID as String] as? Int else { continue }
            return pid_t(pid)
        }
        return nil
    }

    /// Do something with the real pointer and keyboard on Kai's screen, in the app `pid`, then give them back: the
    /// pointer where it was, and the app he was in back in front.
    private func borrow(_ pid: pid_t?, _ body: () -> Void) {
        let back = CGEvent(source: nil)?.location
        let his = frontmost()
        quietUntil = Date().addingTimeInterval(30)
        KaiDisplay.shared.driving = true
        if let pid, his?.processIdentifier != pid {
            activate(pid)
            usleep(160_000)
        }
        body()
        usleep(60_000)
        if let back {
            CGWarpMouseCursorPosition(back)
            CGAssociateMouseAndMouseCursorPosition(1)
        }
        KaiDisplay.shared.driving = false
        if let his, his.processIdentifier != pid { activate(his.processIdentifier) }
        quietUntil = Date().addingTimeInterval(0.5)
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

    // MARK: mouse

    /// A click at a global point on Kai's screen (also used by Hands when an app control there has to be clicked).
    func clickGlobal(_ p: CGPoint, right: Bool = false, count: Int = 1) -> [String: Any] {
        guard waitForPause() else { return KaiHands.busy }
        let pid = owner(at: p)
        borrow(pid) {
            mouse(.mouseMoved, p)
            usleep(40_000)
            for i in 1...max(1, min(3, count)) {
                mouse(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, clickState: Int64(i))
                usleep(20_000)
                mouse(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, clickState: Int64(i))
                usleep(40_000)
            }
        }
        if let pid { workingPid = pid }
        return ["ok": true]
    }

    private func click(_ r: [String: Any]) -> [String: Any] {
        guard let x = num(r["x"]), let y = num(r["y"]) else { return ["error": "x and y are required"] }
        return clickGlobal(point(x, y), right: (r["button"] as? String) == "right", count: int(r["count"]) ?? 1)
    }

    private func drag(_ r: [String: Any]) -> [String: Any] {
        guard let x1 = num(r["x1"]), let y1 = num(r["y1"]), let x2 = num(r["x2"]), let y2 = num(r["y2"]) else {
            return ["error": "x1, y1, x2 and y2 are required"]
        }
        guard waitForPause() else { return KaiHands.busy }
        let a = point(x1, y1), b = point(x2, y2)
        let pid = owner(at: a)
        borrow(pid) {
            mouse(.mouseMoved, a)
            usleep(50_000)
            mouse(.leftMouseDown, a)
            usleep(90_000)
            for i in 1...24 {
                let t = Double(i) / 24
                mouse(.leftMouseDragged, CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t))
                usleep(14_000)
            }
            usleep(90_000)
            mouse(.leftMouseUp, b)
        }
        if let pid { workingPid = pid }
        return ["ok": true]
    }

    private func scroll(_ r: [String: Any]) -> [String: Any] {
        guard waitForPause() else { return KaiHands.busy }
        let b = KaiDisplay.shared.bounds
        let p = (num(r["x"]).flatMap { x in num(r["y"]).map { point(x, $0) } }) ?? CGPoint(x: b.midX, y: b.midY)
        var dy = max(-300, min(300, Int((num(r["dy"]) ?? 0).rounded())))
        var dx = max(-300, min(300, Int((num(r["dx"]) ?? 0).rounded())))
        borrow(nil) {
            mouse(.mouseMoved, p)
            usleep(40_000)
            while dy != 0 || dx != 0 {
                let sy = max(-5, min(5, dy)), sx = max(-5, min(5, dx))
                if let e = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: Int32(-sy), wheel2: Int32(-sx), wheel3: 0) {
                    e.location = p
                    e.post(tap: .cghidEventTap)
                }
                dy -= sy
                dx -= sx
                usleep(12_000)
            }
        }
        return ["ok": true]
    }

    // MARK: keyboard

    private func typingTarget() -> pid_t? {
        if let p = workingPid, NSRunningApplication(processIdentifier: p) != nil { return p }
        return nil
    }

    private func typeText(_ r: [String: Any]) -> [String: Any] {
        guard let text = r["text"] as? String else { return ["error": "text is required"] }
        guard let pid = typingTarget() else { return ["error": "Click into the window on Kai's desktop first (desktop_click), so the typing goes there."] }
        guard waitForPause() else { return KaiHands.busy }
        borrow(pid) {
            for ch in text {
                if ch.isNewline { key(36, []); continue }
                if ch == "\t" { key(48, []); continue }
                let units = Array(String(ch).utf16)
                for down in [true, false] {
                    guard let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                    e.flags = []
                    e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                    e.post(tap: .cghidEventTap)
                }
                usleep(6_000)
            }
        }
        return ["ok": true]
    }

    private static let codes: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
        "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
        "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34,
        "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
        ".": 47, "`": 50,
        "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
        "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "left": 123, "right": 124, "down": 125, "up": 126,
    ]

    private func keys(_ r: [String: Any]) -> [String: Any] {
        guard let spec = r["keys"] as? String, !spec.trimmingCharacters(in: .whitespaces).isEmpty else { return ["error": "keys is required"] }
        guard let pid = typingTarget() else { return ["error": "Click into the window on Kai's desktop first (desktop_click), so the keys go there."] }
        var combos: [(CGKeyCode, CGEventFlags)] = []
        let normalized = spec.lowercased().replacingOccurrences(of: #"\s*\+\s*"#, with: "+", options: .regularExpression)
        for combo in normalized.split(separator: " ") {
            var flags: CGEventFlags = []
            var name = ""
            for part in combo.split(separator: "+").map(String.init) {
                switch part {
                case "cmd", "command", "⌘", "meta": flags.insert(.maskCommand)
                case "shift", "⇧": flags.insert(.maskShift)
                case "alt", "opt", "option", "⌥": flags.insert(.maskAlternate)
                case "ctrl", "control", "⌃": flags.insert(.maskControl)
                default: name = part
                }
            }
            guard let code = KaiHands.codes[name] else { return ["error": "I don't know the key \"\(name)\"."] }
            combos.append((code, flags))
        }
        guard waitForPause() else { return KaiHands.busy }
        borrow(pid) {
            for (code, flags) in combos {
                key(code, flags)
                usleep(60_000)
            }
        }
        return ["ok": true]
    }

    // MARK: opening things over there

    private func windows(of pid: pid_t) -> [AXUIElement] {
        let app = AXUIElementCreateApplication(pid)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, "AXWindows" as CFString, &value) == .success, let list = value as? [AXUIElement] else { return [] }
        return list
    }

    /// Fill Kai's screen with a window (under its menu bar).
    private func moveToKai(_ w: AXUIElement) {
        let b = KaiDisplay.shared.bounds
        var origin = CGPoint(x: b.minX, y: b.minY + 38)
        var size = CGSize(width: b.width, height: b.height - 38)
        if let p = AXValueCreate(.cgPoint, &origin) { AXUIElementSetAttributeValue(w, "AXPosition" as CFString, p) }
        if let s = AXValueCreate(.cgSize, &size) { AXUIElementSetAttributeValue(w, "AXSize" as CFString, s) }
    }

    private func frameOf(_ w: AXUIElement) -> CGRect? {
        var pv: CFTypeRef?, sv: CFTypeRef?
        guard AXUIElementCopyAttributeValue(w, "AXPosition" as CFString, &pv) == .success,
              AXUIElementCopyAttributeValue(w, "AXSize" as CFString, &sv) == .success,
              let pv, let sv else { return nil }
        var p = CGPoint.zero, s = CGSize.zero
        AXValueGetValue(pv as! AXValue, .cgPoint, &p)
        AXValueGetValue(sv as! AXValue, .cgSize, &s)
        return CGRect(origin: p, size: s)
    }

    private func running(bundle: String?, name: String?) -> NSRunningApplication? {
        let apps = NSWorkspace.shared.runningApplications
        if let bundle, let hit = apps.first(where: { $0.bundleIdentifier == bundle }) { return hit }
        if let name {
            let n = name.lowercased()
            return apps.first { ($0.localizedName ?? "").lowercased() == n } ?? apps.first { ($0.localizedName ?? "").lowercased().hasPrefix(n) }
        }
        return nil
    }

    /// Open an app, a file or a web page so its window lands on Kai's screen, never on his.
    private func open(_ r: [String: Any]) -> [String: Any] {
        let appName = ((r["app"] as? String) ?? "").trimmingCharacters(in: .whitespaces)
        let target = ((r["target"] as? String) ?? "").trimmingCharacters(in: .whitespaces)
        guard !appName.isEmpty || !target.isEmpty else { return ["error": "Give an app or something to open."] }

        // A web page: a new Safari window of its own, put straight onto Kai's screen.
        if appName.isEmpty || appName.lowercased() == "safari", let url = URL(string: target), ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            let b = KaiDisplay.shared.bounds
            let safe = url.absoluteString.replacingOccurrences(of: "\\", with: "%5C").replacingOccurrences(of: "\"", with: "%22")
            let script = """
            tell application "Safari"
              make new document with properties {URL:"\(safe)"}
              set bounds of window 1 to {\(Int(b.minX)), \(Int(b.minY) + 38), \(Int(b.maxX)), \(Int(b.maxY))}
            end tell
            """
            let res = Hands.run("/usr/bin/osascript", ["-e", script], timeout: 20)
            if res.status != 0 { return ["error": "Safari didn't open it: \(res.err.trimmingCharacters(in: .whitespacesAndNewlines))"] }
            if let safari = running(bundle: "com.apple.Safari", name: nil) { workingPid = safari.processIdentifier }
            return ["ok": true, "note": "Opened in a new Safari window on Kai's desktop."]
        }

        // Which app this will be, so its new windows can be found and moved over.
        let path = (target as NSString).expandingTildeInPath
        var bundle: String?
        if appName.isEmpty, !target.isEmpty, let appURL = NSWorkspace.shared.urlForApplication(toOpen: URL(fileURLWithPath: path)) {
            bundle = Bundle(url: appURL)?.bundleIdentifier
        }
        let before = running(bundle: bundle, name: appName.isEmpty ? nil : appName)
        let oldFrames = before.map { windows(of: $0.processIdentifier).compactMap(frameOf) } ?? []

        var args = ["-g"]
        if !appName.isEmpty { args += ["-a", appName] }
        if !target.isEmpty { args.append(path) }
        let res = Hands.run("/usr/bin/open", args, timeout: 20)
        if res.status != 0 {
            let msg = res.err.trimmingCharacters(in: .whitespacesAndNewlines)
            return ["error": msg.isEmpty ? "Couldn't open it." : msg]
        }
        // Wait for its window, then take only the windows that weren't there before: his stay where they are.
        let until = Date().addingTimeInterval(8)
        while Date() < until {
            usleep(300_000)
            guard let app = running(bundle: bundle, name: appName.isEmpty ? nil : appName) else { continue }
            let fresh = windows(of: app.processIdentifier).filter { w in
                guard let f = frameOf(w) else { return false }
                return !oldFrames.contains(f) && !KaiDisplay.shared.bounds.intersects(f)
            }
            if !fresh.isEmpty {
                fresh.forEach(moveToKai)
                workingPid = app.processIdentifier
                return ["ok": true, "note": "It's open on Kai's desktop (\(app.localizedName ?? "the app"))."]
            }
            if windows(of: app.processIdentifier).contains(where: { frameOf($0).map(KaiDisplay.shared.bounds.intersects) ?? false }) {
                workingPid = app.processIdentifier
                return ["ok": true, "note": "It's on Kai's desktop."]
            }
        }
        return ["ok": true, "note": "Opened, but no new window showed up to move over (it may have reused a window on his screen; nothing of his was moved). Use the app's menu to open a new window (desktop_menu), then desktop_arrange."]
    }

    /// Move an app's newest window (or all of them: all = true) onto Kai's screen.
    private func arrange(_ r: [String: Any]) -> [String: Any] {
        let name = ((r["app"] as? String) ?? "").trimmingCharacters(in: .whitespaces)
        guard let app = running(bundle: nil, name: name) else { return ["error": "\(name) isn't running."] }
        let all = (r["all"] as? Bool) ?? false
        let list = windows(of: app.processIdentifier)
        guard !list.isEmpty else { return ["error": "\(app.localizedName ?? name) has no windows."] }
        (all ? list : [list[0]]).forEach(moveToKai)
        workingPid = app.processIdentifier
        return ["ok": true]
    }
}
