// The big screen (src/hud.ts, ui/hud.html). When Kai finishes a piece of research it takes over the whole display:
// a dark glass over everything, menu bar and Dock included, with the report laid out on it. Esc, 閉じる on the page,
// or "Kai, close it" gives the desktop back, and whatever app he was in comes back to the front.
//
// It asks the engine GET /api/hud/now about once a second: { seq, open }. When seq moves, it shows `open` (/hud?id=…
// in a web view) or, when that's null, goes away. The voice pill stays above it, so he can keep talking to Kai.
// Links on the page (a source, a video) open in his browser and the big screen steps aside for them.

import AppKit
import WebKit

private final class TakeoverWindow: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

private final class TakeoverWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// The web view's delegate (also Kai's desktop's, KaiSpace.swift). WebKit calls it on the main thread; it hands everything on.
final class TakeoverDelegate: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    var base = ""
    var onExternal: ((URL) -> Void)?
    var onClose: (() -> Void)?
    var onLoaded: ((Bool) -> Void)?
    /// Kai's desktop page says where its screen goes (ui/space.html).
    var onSlot: (([String: Any]) -> Void)?

    private func isOwn(_ url: URL) -> Bool {
        guard let own = URL(string: base) else { return false }
        return url.host == own.host && url.port == own.port
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.allow)
            return
        }
        if scheme == "about" || ((scheme == "http" || scheme == "https") && isOwn(url) && (url.path == "/hud" || url.path == "/space")) {
            decisionHandler(.allow)
            return
        }
        // Images and the like load as they are; anything that would leave the page goes to his browser instead.
        if navigationAction.targetFrame?.isMainFrame ?? true {
            decisionHandler(.cancel)
            if scheme == "http" || scheme == "https" { onExternal?(url) }
            return
        }
        decisionHandler(.allow)
    }

    /// target="_blank": his browser, not a second web view.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" { onExternal?(url) }
        return nil
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        switch body["action"] as? String {
        case "close": onClose?()
        case "slot": onSlot?(body)
        default: break
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { onLoaded?(true) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { onLoaded?(false) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { onLoaded?(false) }
}

@MainActor
final class TakeoverPanel: NSObject {
    static let shared = TakeoverPanel()
    /// Is the big screen up? The pill reads this when it's rebuilt, so it comes back above it.
    private(set) static var isUp = false
    /// The pill's level while the big screen is up: just above it.
    static let pillLevel = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 2)

    private var base = ""
    private var window: TakeoverWindow?
    private var web: WKWebView?
    private var blur: NSVisualEffectView?
    private let delegate = TakeoverDelegate()
    /// The report on screen, and the engine's last change number.
    private var showing: String?
    private var seq: Int?
    private var pageLoaded = false
    private var poll: Task<Void, Never>?
    private var keyMonitor: Any?
    /// Whatever he was in before the big screen came up: it gets the front back after.
    private var previousApp: NSRunningApplication?
    private var onChange: ((Bool) -> Void)?

    func start(base: String, onChange: @escaping (Bool) -> Void) {
        guard poll == nil else { return }
        self.base = base
        self.onChange = onChange
        delegate.base = base
        delegate.onExternal = { [weak self] url in
            MainActor.assumeIsolated {
                NSWorkspace.shared.open(url)
                self?.hide(tellEngine: true, giveBackFocus: false)
            }
        }
        delegate.onClose = { [weak self] in MainActor.assumeIsolated { self?.hide(tellEngine: false) } }
        delegate.onLoaded = { [weak self] ok in MainActor.assumeIsolated { self?.pageLoaded = ok } }
        poll = Task { [weak self] in
            while !Task.isCancelled {
                await self?.check()
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    /// What should be on the screen? Acts only on a change, so a report he closed doesn't come straight back.
    private func check() async {
        guard let url = URL(string: base + "/api/hud/now") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2
        guard let (d, _) = try? await URLSession.shared.data(for: req),
              let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let s = (o["seq"] as? NSNumber)?.intValue else { return }
        let open = o["open"] as? String
        let before = seq
        seq = s
        // The first answer after the app starts only sets the baseline: a report left up before a restart stays down.
        guard let before, s != before else { return }
        if let open { show(open) } else { hide(tellEngine: false) }
    }

    private func makeWindow() {
        let w = TakeoverWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600), styleMask: [.borderless, .fullSizeContentView], backing: .buffered, defer: false)
        // Above the menu bar and the Dock; the pill goes above this while it's up (pillLevel).
        w.level = .statusBar
        w.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        w.isOpaque = false
        w.backgroundColor = .clear
        w.hasShadow = false
        w.hidesOnDeactivate = false
        w.isReleasedWhenClosed = false
        w.animationBehavior = .none

        let root = NSView(frame: w.contentLayoutRect)
        root.wantsLayer = true
        // The desktop shows through, blurred and darkened; the page lays its own glass and the report over that.
        let b = NSVisualEffectView(frame: root.bounds)
        b.material = .hudWindow
        b.blendingMode = .behindWindow
        b.state = .active
        b.appearance = NSAppearance(named: .darkAqua)
        b.autoresizingMask = [.width, .height]

        let config = WKWebViewConfiguration()
        config.userContentController.add(delegate, name: "kai")
        let v = TakeoverWebView(frame: root.bounds, configuration: config)
        v.setValue(false, forKey: "drawsBackground")
        v.navigationDelegate = delegate
        v.uiDelegate = delegate
        v.autoresizingMask = [.width, .height]

        root.addSubview(b)
        root.addSubview(v)
        w.contentView = root
        window = w
        web = v
        blur = b
    }

    /// The screen he's looking at: the one with the mouse on it.
    private func currentScreen() -> NSScreen? {
        let m = NSEvent.mouseLocation
        return NSScreen.screens.first { NSMouseInRect(m, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens.first
    }

    func show(_ id: String) {
        // Kai's desktop, when it's on: the report goes up there and he's taken over to it; his own desktop stays as it was.
        if KaiSpace.shared.presentHud(id) {
            showing = id
            return
        }
        guard let screen = currentScreen() else { return }
        if window == nil { makeWindow() }
        guard let window, let web else { return }
        window.setFrame(screen.frame, display: false)
        if let root = window.contentView {
            blur?.frame = root.bounds
            web.frame = root.bounds
        }
        if showing != id, let url = URL(string: base + "/hud?id=" + id) {
            pageLoaded = false
            web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8))
        }
        showing = id
        guard !window.isVisible || window.alphaValue < 1 else { return }

        let me = ProcessInfo.processInfo.processIdentifier
        if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != me { previousApp = front }
        window.alphaValue = 0
        window.orderFrontRegardless()
        // It takes the keyboard while it's up, so Esc and the arrow keys reach the page.
        NSApp.activate(ignoringOtherApps: true)
        window.makeKey()
        window.makeFirstResponder(web)
        NSAnimationContext.runAnimationGroup { c in
            c.duration = 0.2
            window.animator().alphaValue = 1
        }
        watchEscape(true)
        Self.isUp = true
        onChange?(true)
    }

    func hide(tellEngine: Bool, giveBackFocus: Bool = true) {
        showing = nil
        if tellEngine { post("/api/hud/close") }
        if KaiSpace.shared.hud != nil { KaiSpace.shared.closeHud(goBack: false, tellEngine: false) }
        guard let window, window.isVisible else { return }
        watchEscape(false)
        Self.isUp = false
        onChange?(false)
        let back = giveBackFocus ? previousApp : nil
        previousApp = nil
        NSAnimationContext.runAnimationGroup({ c in
            c.duration = 0.18
            window.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            Task { @MainActor in
                // A new report may have come up during the fade: then it stays.
                guard let self, self.showing == nil else { return }
                window.orderOut(nil)
                self.web?.loadHTMLString("", baseURL: nil)
                back?.activate(options: [])
            }
        })
    }

    /// The page handles Esc itself (first out of a zoomed block, then away). If the page didn't load (the engine is
    /// restarting), Esc still has to work.
    private func watchEscape(_ on: Bool) {
        if let m = keyMonitor {
            NSEvent.removeMonitor(m)
            keyMonitor = nil
        }
        guard on else { return }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
            MainActor.assumeIsolated {
                guard let self, e.keyCode == 53, !self.pageLoaded, e.window === self.window else { return e }
                self.hide(tellEngine: true)
                return nil
            }
        }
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
}
