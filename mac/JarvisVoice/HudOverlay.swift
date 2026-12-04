// The heads-up display: ui/overlay.html, drawn see-through over his whole screen. It comes up when he talks to Kai
// (and fades a moment after), and stays up when he pins it: the menu, ⌥⇧H, or "Kai, HUD on" (the engine keeps that,
// GET /api/overlay). It never takes a click or the keyboard: everything passes through to whatever he's working in.
// The page gets Kai's voice state, what's being said, and the loudness, straight from here, so the reactor in the
// middle moves with the voice.

import AppKit
import Combine
import WebKit

/// Keeps the overlay page on its own page: anything else it would open goes to his browser.
private final class OverlayDelegate: NSObject, WKNavigationDelegate {
    var onLoaded: ((Bool) -> Void)?

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.allow) }
        if url.path == "/overlay" || url.scheme == "about" || !(navigationAction.targetFrame?.isMainFrame ?? true) {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { onLoaded?(true) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { onLoaded?(false) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { onLoaded?(false) }
}

@MainActor
final class HudOverlay: NSObject {
    static let shared = HudOverlay()

    /// Above his windows, below the pill (floating) and the ask card (status bar).
    static let level = NSWindow.Level(rawValue: NSWindow.Level.floating.rawValue - 1)

    private var base = ""
    private weak var controller: Controller?
    private var window: NSPanel?
    private var web: WKWebView?
    private let delegate = OverlayDelegate()
    private var loaded = false
    private var subs: [AnyCancellable] = []
    private var poll: Task<Void, Never>?
    private var levelTimer: Timer?
    private var hideWork: DispatchWorkItem?
    private(set) var up = false

    /// Pinned up (kept by the engine, so the menu, the hotkey and his voice all change the same thing).
    private(set) var pinned = false
    /// Come up whenever he talks to Kai (menu option; on by default).
    var onSummon: Bool = UserDefaults.standard.object(forKey: "hudOnSummon") as? Bool ?? true {
        didSet { UserDefaults.standard.set(onSummon, forKey: "hudOnSummon"); evaluate() }
    }
    /// The menu items that show these, kept ticked.
    weak var pinItem: NSMenuItem?
    weak var summonItem: NSMenuItem?

    func start(base: String, controller: Controller) {
        guard poll == nil else { return }
        self.base = base
        self.controller = controller
        delegate.onLoaded = { [weak self] ok in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.loaded = ok
                if ok { self.pushAll(boot: self.up) }
            }
        }
        subs.append(controller.$state.removeDuplicates().sink { [weak self] s in
            Task { @MainActor in
                self?.js("kai.state(\(Self.quote(Self.word(s))))")
                self?.evaluate()
            }
        })
        subs.append(controller.$summoned.removeDuplicates().sink { [weak self] _ in
            Task { @MainActor in self?.evaluate() }
        })
        subs.append(controller.$caption.removeDuplicates().sink { [weak self] t in
            Task { @MainActor in self?.js("kai.caption(\(Self.quote(t)))") }
        })
        poll = Task { [weak self] in
            while !Task.isCancelled {
                await self?.checkPinned()
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            }
        }
        refreshChecks()
    }

    // MARK: what the engine says

    private func checkPinned() async {
        guard let url = URL(string: base + "/api/overlay") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2
        guard let (d, _) = try? await URLSession.shared.data(for: req),
              let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return }
        let p = (o["pinned"] as? Bool) ?? false
        if p != pinned {
            pinned = p
            js("kai.pinned(\(p))")
            refreshChecks()
            evaluate()
        }
    }

    func togglePinned() { setPinned(!pinned) }

    func setPinned(_ on: Bool) {
        pinned = on
        refreshChecks()
        evaluate()
        js("kai.pinned(\(on))")
        guard let url = URL(string: base + "/api/overlay") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 3
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["pinned": on])
        URLSession.shared.dataTask(with: req).resume()
    }

    func refreshChecks() {
        pinItem?.state = pinned ? .on : .off
        summonItem?.state = onSummon ? .on : .off
    }

    // MARK: up or down

    private var wanted: Bool {
        guard let c = controller else { return pinned }
        if TakeoverPanel.isUp { return false } // the research big screen is up: that's the show
        if pinned { return true }
        guard onSummon else { return false }
        let active = c.state == .listening || c.state == .thinking || c.state == .speaking || c.state == .confirming
        return c.summoned || active
    }

    func evaluate() {
        if wanted {
            hideWork?.cancel()
            hideWork = nil
            if !up { show() }
        } else if up, hideWork == nil {
            // A beat after he's done, so it doesn't flicker between one sentence and the next.
            let work = DispatchWorkItem { [weak self] in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.hideWork = nil
                    if !self.wanted { self.hide() }
                }
            }
            hideWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
        }
    }

    private func makeWindow() {
        let w = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
                        styleMask: [.borderless, .nonactivatingPanel, .fullSizeContentView],
                        backing: .buffered, defer: false)
        w.level = HudOverlay.level
        w.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        w.isOpaque = false
        w.backgroundColor = .clear
        w.hasShadow = false
        w.hidesOnDeactivate = false
        w.isReleasedWhenClosed = false
        w.ignoresMouseEvents = true
        w.animationBehavior = .none
        w.sharingType = .none // out of screenshots and screen sharing
        let v = WKWebView(frame: w.contentLayoutRect, configuration: WKWebViewConfiguration())
        v.setValue(false, forKey: "drawsBackground")
        v.navigationDelegate = delegate
        v.autoresizingMask = [.width, .height]
        w.contentView = v
        window = w
        web = v
    }

    private func load() {
        guard let web, let url = URL(string: base + "/overlay") else { return }
        loaded = false
        web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6))
    }

    /// The screen he's on, minus the menu bar and the Dock.
    private func currentScreen() -> NSScreen? {
        let m = NSEvent.mouseLocation
        return NSScreen.screens.first { NSMouseInRect(m, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens.first
    }

    func show() {
        if window == nil { makeWindow() }
        guard let window, let screen = currentScreen() else { return }
        up = true
        window.setFrame(screen.visibleFrame, display: false)
        if !loaded { load() } else { pushAll(boot: true) }
        window.alphaValue = 0
        window.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { c in
            c.duration = 0.3
            window.animator().alphaValue = 1
        }
        startLevels()
    }

    func hide() {
        guard let window, up else { return }
        up = false
        stopLevels()
        NSAnimationContext.runAnimationGroup({ c in
            c.duration = 0.4
            window.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            Task { @MainActor in
                guard let self, !self.up else { return }
                window.orderOut(nil)
                self.js("kai.visible(false)")
            }
        })
    }

    // MARK: talking to the page

    private func pushAll(boot: Bool) {
        guard let c = controller else { return }
        js("kai.visible(true)")
        js("kai.pinned(\(pinned))")
        js("kai.state(\(Self.quote(Self.word(c.state))))")
        js("kai.caption(\(Self.quote(c.caption)))")
        if boot { js("kai.boot()") }
    }

    /// The voice's loudness, twenty times a second while it's up and someone is talking.
    private func startLevels() {
        stopLevels()
        levelTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let c = self.controller, self.up else { return }
                let v: Float = c.state == .speaking ? c.levels.out : c.state == .listening ? c.levels.mic : 0
                self.js(String(format: "kai.level(%.3f)", Double(min(1, max(0, v)))))
            }
        }
    }

    private func stopLevels() {
        levelTimer?.invalidate()
        levelTimer = nil
    }

    private func js(_ code: String) {
        guard loaded, let web else { return }
        web.evaluateJavaScript("window.kai && \(code)", completionHandler: nil)
    }

    private static func word(_ s: JState) -> String {
        switch s {
        case .idle: return "idle"
        case .listening: return "listening"
        case .thinking: return "thinking"
        case .speaking: return "speaking"
        case .confirming: return "confirming"
        case .offline: return "offline"
        }
    }

    /// A Swift string as a JavaScript string literal.
    private static func quote(_ s: String) -> String {
        guard let d = try? JSONEncoder().encode(s), let q = String(data: d, encoding: .utf8) else { return "\"\"" }
        return q
    }
}
