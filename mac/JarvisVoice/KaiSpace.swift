// Kai's own desktop, part two: the desktop itself. A full-screen window called "Kai" gets a Space of its own in
// Mission Control, next to his: three fingers across the trackpad (or Ctrl-→) and he's there. It's a HUD, always on
// (ui/space.html): Kai's live screen (KaiDisplay.swift) framed in the middle, what it's doing, what needs him and its
// reports around it. The page leaves a hole for the screen and says where it is; the screen is drawn under the page.
// A report from the big screen (src/hud.ts) takes over the whole HUD; Esc goes back to the HUD, Esc again (or Ctrl-←)
// back to whatever he was in.
//
// The window is made the first time Kai needs its desktop. Making a full-screen window always slides over to it, so
// when it's made for background work, he's slid straight back.

import AppKit
import QuartzCore
import WebKit

@MainActor
final class KaiSpace: NSObject, NSWindowDelegate {
    static let shared = KaiSpace()

    /// Menu bar → Kai's desktop. On by default.
    static var enabled: Bool {
        get { UserDefaults.standard.object(forKey: "kaiDesktop") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "kaiDesktop") }
    }

    private var base = ""
    private var window: NSWindow?
    private var web: WKWebView?
    private var caption: NSTextField?
    private let screen = CALayer()
    private let delegate = TakeoverDelegate()
    /// The report up on Kai's desktop, if one is.
    private(set) var hud: String?
    /// Whatever he was in before he came over: Esc (or closing a report) takes him back to it.
    private var previousApp: NSRunningApplication?
    private var slideBackWhenReady = false
    private var keyMonitor: Any?

    func start(base: String) {
        self.base = base
        delegate.base = base
        // A link on a report (a source, a video): his browser, and him back on his own desktop to read it.
        delegate.onExternal = { [weak self] url in
            MainActor.assumeIsolated {
                NSWorkspace.shared.open(url)
                self?.closeHud(goBack: true, tellEngine: true)
            }
        }
        // The page's own close (Esc, 閉じる) already told the engine. Off a report: back to the HUD. Off the HUD: home.
        delegate.onClose = { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                if self.hud != nil { self.closeHud(goBack: false, tellEngine: false) } else { self.goBack() }
            }
        }
        // If the page can't load (the engine is restarting), the plain caption line says where he is.
        delegate.onLoaded = { [weak self] ok in MainActor.assumeIsolated { self?.caption?.isHidden = ok } }
        delegate.onSlot = { [weak self] body in MainActor.assumeIsolated { self?.place(body) } }
        KaiDisplay.shared.onFrame = { [weak self] pixels in
            guard let surface = CVPixelBufferGetIOSurface(pixels)?.takeUnretainedValue() else { return }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    // The frame is kept alongside its surface so the pool doesn't reuse it while it's on screen.
                    self?.current = pixels
                    self?.screen.contents = surface
                }
            }
        }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
            MainActor.assumeIsolated {
                // Esc on Kai's desktop with no report up: back to his. (With a report up, the page handles Esc.)
                guard let self, e.keyCode == 53, let w = self.window, e.window === w, self.hud == nil else { return e }
                self.goBack()
                return nil
            }
        }
    }

    private var current: CVPixelBuffer?

    // MARK: the window

    /// Make Kai's desktop if it isn't there. `bringForward`: and take him to it.
    @discardableResult
    func open(bringForward: Bool) -> Bool {
        guard KaiSpace.enabled else { return false }
        let haveScreen = KaiDisplay.shared.ensure()
        if let w = window {
            if bringForward { front(w) }
            updateCaption(haveScreen)
            return true
        }
        rememberWhereHeIs()
        let frame = NSScreen.main?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let w = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        w.title = "Kai"
        w.titleVisibility = .hidden
        w.titlebarAppearsTransparent = true
        w.isReleasedWhenClosed = false
        w.collectionBehavior = [.fullScreenPrimary, .managed]
        w.backgroundColor = .black
        w.appearance = NSAppearance(named: .darkAqua)
        w.delegate = self

        let root = NSView(frame: NSRect(origin: .zero, size: frame.size))
        root.wantsLayer = true
        root.layer?.backgroundColor = NSColor(red: 0.02, green: 0.02, blue: 0.02, alpha: 1).cgColor
        screen.frame = root.bounds
        screen.autoresizingMask = [.layerWidthSizable, .layerHeightSizable]
        screen.contentsGravity = .resizeAspect
        screen.backgroundColor = NSColor.black.cgColor
        root.layer?.addSublayer(screen)

        // A quiet line along the bottom: whose desktop this is, and how to get back.
        let cap = NSTextField(labelWithString: "")
        cap.font = NSFont(name: "DotGothic16-Regular", size: 15) ?? NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)
        cap.textColor = NSColor(red: 1.0, green: 0.64, blue: 0.1, alpha: 0.9)
        cap.backgroundColor = NSColor(white: 0.02, alpha: 0.8)
        cap.drawsBackground = true
        cap.alignment = .center
        cap.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(cap)
        NSLayoutConstraint.activate([
            cap.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            cap.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -10),
        ])

        let config = WKWebViewConfiguration()
        config.userContentController.add(delegate, name: "kai")
        let v = WKWebView(frame: root.bounds, configuration: config)
        v.setValue(false, forKey: "drawsBackground")
        v.navigationDelegate = delegate
        v.uiDelegate = delegate
        v.autoresizingMask = [.width, .height]
        root.addSubview(v)
        // Kai's screen stays hidden until the page says where it goes.
        screen.isHidden = true

        w.contentView = root
        window = w
        web = v
        caption = cap
        cap.isHidden = true // the HUD says all this itself; the line only shows if the page can't load
        loadHome()
        updateCaption(haveScreen)
        slideBackWhenReady = !bringForward
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak w] in
            MainActor.assumeIsolated {
                guard let w, !w.styleMask.contains(.fullScreen) else { return }
                w.toggleFullScreen(nil)
            }
        }
        return true
    }

    private func updateCaption(_ haveScreen: Bool) {
        caption?.stringValue = haveScreen
            ? "  KAI · 自分の机  —  Kai's desktop  ·  Esc or Ctrl-← to go back  "
            : "  KAI · 自分の机  —  \(KaiDisplay.shared.problem ?? "Kai's screen isn't available")  "
    }

    private func rememberWhereHeIs() {
        let me = ProcessInfo.processInfo.processIdentifier
        if let f = NSWorkspace.shared.frontmostApplication, f.processIdentifier != me { previousApp = f }
    }

    private func front(_ w: NSWindow) {
        rememberWhereHeIs()
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// Back to his own desktop: the app he was in, which macOS shows on its own Space.
    func goBack() {
        if let app = previousApp, !app.isTerminated {
            app.activate(options: [])
        } else if let finder = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.finder").first {
            finder.activate(options: [])
        }
    }

    /// Menu bar, "Kai, show me your desktop": go there.
    func show() {
        open(bringForward: true)
    }

    // MARK: reports

    /// Put a report up on Kai's desktop and take him to it. False: Kai's desktop is off, so the caller covers his
    /// screen the old way instead.
    func presentHud(_ id: String) -> Bool {
        guard open(bringForward: true), let web else { return false }
        if hud != id, let url = URL(string: base + "/hud?id=" + id) {
            web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8))
        }
        hud = id
        screen.isHidden = true
        window?.makeFirstResponder(web)
        return true
    }

    /// The HUD: Kai's desktop as it is between reports.
    private func loadHome() {
        guard let web, let url = URL(string: base + "/space") else { return }
        web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8))
    }

    /// The page's hole for Kai's screen, in page points from the top left: put the screen there.
    private func place(_ b: [String: Any]) {
        guard hud == nil, let root = window?.contentView,
              let x = (b["x"] as? NSNumber)?.doubleValue, let y = (b["y"] as? NSNumber)?.doubleValue,
              let w = (b["w"] as? NSNumber)?.doubleValue, let h = (b["h"] as? NSNumber)?.doubleValue, w > 10, h > 10 else { return }
        let vw = (b["vw"] as? NSNumber)?.doubleValue ?? Double(root.bounds.width)
        let k = vw > 0 ? Double(root.bounds.width) / vw : 1
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        screen.autoresizingMask = []
        screen.frame = CGRect(x: x * k, y: Double(root.bounds.height) - (y + h) * k, width: w * k, height: h * k)
        screen.isHidden = false
        CATransaction.commit()
    }

    func closeHud(goBack back: Bool, tellEngine: Bool) {
        let had = hud != nil
        hud = nil
        if had { loadHome() }
        if tellEngine, had { post("/api/hud/close") }
        if back, had { goBack() }
    }

    private func post(_ path: String) {
        guard let url = URL(string: base + path) else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)
        req.timeoutInterval = 3
        URLSession.shared.dataTask(with: req).resume()
    }

    // MARK: NSWindowDelegate

    func windowDidEnterFullScreen(_ notification: Notification) {
        guard slideBackWhenReady else { return }
        slideBackWhenReady = false
        // Made for background work: he didn't ask to come over, so he goes straight back.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in MainActor.assumeIsolated { self?.goBack() } }
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        guard let w = window else { return }
        KaiDisplay.shared.setLive(w.occlusionState.contains(.visible))
    }

    func windowWillClose(_ notification: Notification) {
        // He closed Kai's desktop: its Space goes with it. Kai's screen stays, and the next need makes a new one.
        if hud != nil { post("/api/hud/close") }
        hud = nil
        window = nil
        web = nil
        caption = nil
        KaiDisplay.shared.setLive(false)
    }
}
