// The notch: the one place on his screen where Kai shows things (Dec 12: "take away the HUD, it can just show on the
// notch; the notch should show images, sketches and everything"). A black shape flush with the top of the screen,
// like the Dynamic Island: it widens while he talks and Kai answers (the voice strip: the state dot, the bars, the
// words), and drops down into a panel for a question that needs him, a picture or a sketch, a report walked through
// item by item, or, when he rests the mouse on it, what needs him, what's running, what's done and what's worth doing.
// It replaces the side panel, the full-screen report, the card in the corner and the pill.
//
// What drops down is a page (ui/notch.html, fed by GET /api/notch). The page says how big it is and whether it wants
// to be open; this file draws the shape around it and decides when it shows.

import AppKit
import Combine
import SwiftUI
import WebKit

/// Flush with the top of the screen, with small curved shoulders where it meets the menu bar, rounded at the bottom.
struct NotchShape: Shape {
    var bottom: CGFloat = 20
    var shoulder: CGFloat = 8

    func path(in r: CGRect) -> Path {
        let s = shoulder
        let b = max(0, min(bottom, r.height / 2, (r.width - 2 * s) / 2))
        var p = Path()
        p.move(to: CGPoint(x: r.minX, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX, y: r.minY))
        p.addQuadCurve(to: CGPoint(x: r.maxX - s, y: r.minY + s), control: CGPoint(x: r.maxX - s, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX - s, y: r.maxY - b))
        p.addQuadCurve(to: CGPoint(x: r.maxX - s - b, y: r.maxY), control: CGPoint(x: r.maxX - s, y: r.maxY))
        p.addLine(to: CGPoint(x: r.minX + s + b, y: r.maxY))
        p.addQuadCurve(to: CGPoint(x: r.minX + s, y: r.maxY - b), control: CGPoint(x: r.minX + s, y: r.maxY))
        p.addLine(to: CGPoint(x: r.minX + s, y: r.minY + s))
        p.addQuadCurve(to: CGPoint(x: r.minX, y: r.minY), control: CGPoint(x: r.minX + s, y: r.minY))
        p.closeSubpath()
        return p
    }
}

@MainActor
final class NotchModel: ObservableObject {
    /// How big the page's content is (0 when it has nothing to show).
    @Published var pageSize: CGSize = .zero
    /// The page has something that should come down without him asking (a question, a report, a new picture).
    @Published var pageOpen = false
    /// The mouse is on the notch (or resting at the top centre).
    @Published var hover = false
    /// The camera cutout on this screen, if it has one: the notch is drawn around it.
    @Published var topInset: CGFloat = 0
    @Published var minWidth: CGFloat = 200
    /// When the page last felt the pointer move on it (a heartbeat from ui/notch.html): the notch stays open while
    /// it's recent, whatever the size measurement says (Dec 12: it folded up under his mouse).
    var pagePointerAt: Date?
}

/// The notch's size right now (measured by SwiftUI), so clicks land on it and pass through everywhere else.
struct NotchSizeKey: PreferenceKey {
    static var defaultValue: CGSize = .zero
    /// The notch is the one view that sets this; its siblings (the Spacer under it) report the default. Taking the last
    /// value let the Spacer's zero win, so the notch always measured as nothing: clicks went straight through it and it
    /// folded as soon as the pointer left the top edge (Dec 12-13). The biggest value is the notch's.
    static func reduce(value: inout CGSize, nextValue: () -> CGSize) {
        let n = nextValue()
        if n.width * n.height > value.width * value.height { value = n }
    }
}

/// The voice strip: the state dot, the bars, and what's being said (the pill's own view, now inside the notch). Tap it
/// to talk or cut in, as before.
struct NotchStrip: View {
    @ObservedObject var c: Controller
    var body: some View { PillView(c: c) }
}

/// The page, in the notch. The web view is made once and kept, so the page keeps its place and its timers.
struct NotchWeb: NSViewRepresentable {
    let web: WKWebView
    func makeNSView(context: Context) -> WKWebView { web }
    func updateNSView(_ nsView: WKWebView, context: Context) {}
}

struct NotchView: View {
    @ObservedObject var c: Controller
    @ObservedObject var m: NotchModel
    let web: WKWebView

    var body: some View {
        // The voice strip is there while he's talking to Kai (and a moment after), not all the time: the menu's
        // "keep it on screen" was for the old pill. Resting the mouse on the notch shows the rest.
        let strip = c.summoned
        let page = m.pageSize.height > 0 && (m.hover || m.pageOpen)
        let shown = strip || page || m.hover
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                // Under the camera cutout (or the menu bar's middle): nothing can be seen there.
                Color.clear.frame(width: 1, height: shown ? m.topInset : 0)
                if strip {
                    NotchStrip(c: c)
                }
                // Always here, so the page keeps its place; folded to nothing when it has nothing to show.
                NotchWeb(web: web)
                    .frame(width: page ? m.pageSize.width : 1, height: page ? m.pageSize.height : 1)
                    .opacity(page ? 1 : 0)
                if shown && !strip && !page {
                    // Resting on it before the lists have loaded.
                    Color.clear.frame(width: 1, height: 26)
                }
            }
            .padding(.horizontal, shown ? 14 : 0)
            .padding(.bottom, page ? 4 : (shown ? 2 : 0))
            .frame(minWidth: shown ? m.minWidth : 0)
            .background(NotchShape().fill(Color.black).shadow(color: Color.black.opacity(0.4), radius: 12, x: 0, y: 6).opacity(shown ? 1 : 0))
            .background(GeometryReader { g in Color.clear.preference(key: NotchSizeKey.self, value: shown ? g.size : .zero) })
            Spacer(minLength: 0)
        }
        .frame(width: NotchPanel.size.width, height: NotchPanel.size.height, alignment: .top)
        .animation(.spring(response: 0.38, dampingFraction: 0.82), value: shown)
        .animation(.spring(response: 0.38, dampingFraction: 0.82), value: m.pageSize)
        .animation(.spring(response: 0.38, dampingFraction: 0.82), value: page)
        .onPreferenceChange(NotchSizeKey.self) { size in NotchMetrics.size = size }
        .environment(\.colorScheme, .dark)
    }
}

enum NotchMetrics { static var size = CGSize.zero }

private final class NotchWindow: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private final class NotchWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    /// A click in the notch (the question box on a thread) takes the keyboard, without bringing Kai's app forward.
    override var needsPanelToBecomeKey: Bool { true }
}

/// Talks to the page: its size and wishes come in; links go to his browser.
final class NotchBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    var base = ""
    var onSize: ((CGSize) -> Void)?
    var onPointer: ((Bool) -> Void)?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
        if action == "size" {
            let w = (body["w"] as? NSNumber)?.doubleValue ?? 0
            let h = (body["h"] as? NSNumber)?.doubleValue ?? 0
            onSize?(CGSize(width: w, height: h))
        } else if action == "pointer" {
            onPointer?((body["in"] as? Bool) ?? false)
        } else if action == "open", let s = body["url"] as? String, let url = URL(string: s) {
            NSWorkspace.shared.open(url)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let own = URL(string: base)
        if url.scheme == "about" || (url.host == own?.host && url.port == own?.port && url.path == "/notch") || !(navigationAction.targetFrame?.isMainFrame ?? true) {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        if url.scheme == "http" || url.scheme == "https" { NSWorkspace.shared.open(url) }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    /// The engine restarted under the page: load it again in a moment.
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { retry(webView) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { retry(webView) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { retry(webView) }

    private func retry(_ webView: WKWebView) {
        let target = base + "/notch"
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
            if let url = URL(string: target) { webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5)) }
        }
    }
}

@MainActor
final class NotchPanel: NSObject {
    static let shared = NotchPanel()
    static let size = CGSize(width: 760, height: 720)
    /// Above the menu bar, so the notch can come down over it.
    static let level = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 2)

    private(set) var active = false
    private var panel: NotchWindow?
    private var web: WKWebView?
    private let bridge = NotchBridge()
    private let model = NotchModel()
    private var controller: Controller?
    private var tick: Timer?
    private var monitors: [Any] = []
    private var watches: [AnyCancellable] = []
    private var topSince: Date?
    private var awaySince: Date?
    private var reload: Task<Void, Never>?
    private var poll: Task<Void, Never>?
    private var lastSig = ""

    private let dwell: TimeInterval = 0.18
    private let linger: TimeInterval = 1.0

    /// Say the notch is in charge before anything else is drawn (the old pill panel checks this when it's made).
    func claim() { active = true }

    func start(base: String, controller: Controller) {
        guard panel == nil else { return }
        active = true
        self.controller = controller
        bridge.base = base
        bridge.onPointer = { [weak self] inside in
            MainActor.assumeIsolated { self?.model.pagePointerAt = inside ? Date() : nil }
        }
        bridge.onSize = { [weak self] size in
            MainActor.assumeIsolated {
                guard let self else { return }
                if self.model.pageSize != size { self.model.pageSize = size }
            }
        }

        let config = WKWebViewConfiguration()
        config.userContentController.add(bridge, name: "notch")
        let w = NotchWebView(frame: NSRect(x: 0, y: 0, width: 680, height: 10), configuration: config)
        w.setValue(false, forKey: "drawsBackground")
        w.navigationDelegate = bridge
        w.uiDelegate = bridge
        web = w

        let p = NotchWindow(contentRect: NSRect(origin: .zero, size: NotchPanel.size),
                            styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
                            backing: .buffered, defer: false)
        p.level = NotchPanel.level
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.hidesOnDeactivate = false
        p.becomesKeyOnlyIfNeeded = true
        p.ignoresMouseEvents = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        p.sharingType = .none // money, customers and his screen stay out of screen shares and recordings
        let host = NSHostingView(rootView: NotchView(c: controller, m: model, web: w))
        host.frame = NSRect(origin: .zero, size: NotchPanel.size)
        p.contentView = host
        panel = p
        place()
        p.orderFrontRegardless()

        if let url = URL(string: base + "/notch") { w.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5)) }

        let t = Timer.scheduledTimer(withTimeInterval: 1.0 / 15.0, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.watchMouse() }
        }
        RunLoop.main.add(t, forMode: .common)
        tick = t
        let moved: (NSEvent) -> Void = { [weak self] _ in MainActor.assumeIsolated { self?.watchMouse() } }
        if let g = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved], handler: moved) { monitors.append(g) }
        if let l = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved], handler: { e in moved(e); return e }) { monitors.append(l) }

        // Talking to it brings the notch to the screen he's on.
        watches.append(controller.$visible.removeDuplicates().sink { [weak self] up in
            Task { @MainActor in if up { self?.place() } }
        })
        for name in [NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.didWakeNotification] {
            NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.keepOnScreen() }
            }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.place() }
        }
        // What should come down, checked here rather than by the page (a folded-up page may be paused by WebKit).
        poll = Task { [weak self] in
            while !Task.isCancelled {
                await self?.check()
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            }
        }
        // The page reloads now and then, in case the engine restarted and it lost its way.
        reload = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 30 * 60 * 1_000_000_000)
                guard let self, !self.model.hover, !self.model.pageOpen, let u = URL(string: base + "/notch") else { continue }
                self.web?.load(URLRequest(url: u, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5))
            }
        }
    }

    /// A question, a report or a picture comes down once on its own; then it folds up and is there when he hovers
    /// (Dec 12). The engine says what's down right now ("open"), so the page and this agree.
    private func check() async {
        guard let url = URL(string: bridge.base + "/api/notch") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2
        guard let (d, _) = try? await URLSession.shared.data(for: req),
              let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return }
        let sig = o["sig"] as? String ?? ""
        let open = o["open"] as? Bool ?? false
        if model.pageOpen != open {
            if open { place() }
            model.pageOpen = open
        }
        if sig != lastSig {
            lastSig = sig
            web?.evaluateJavaScript("window.notchRefresh && window.notchRefresh()", completionHandler: nil)
        }
    }

    private func screenUnderMouse() -> NSScreen? {
        let m = NSEvent.mouseLocation
        return NSScreen.screens.first { NSMouseInRect(m, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens.first
    }

    /// Top centre of the screen he's on, flush with its top edge. On a screen with a camera cutout, the notch is at
    /// least as wide as the cutout and its content starts below it.
    func place() {
        guard let p = panel, let screen = screenUnderMouse() else { return }
        let f = screen.frame
        p.setFrameOrigin(NSPoint(x: (f.midX - NotchPanel.size.width / 2).rounded(), y: f.maxY - NotchPanel.size.height))
        var inset: CGFloat = 0
        var width: CGFloat = 200
        if #available(macOS 12.0, *) {
            inset = screen.safeAreaInsets.top
            if inset > 0, let left = screen.auxiliaryTopLeftArea, let right = screen.auxiliaryTopRightArea {
                width = max(200, f.width - left.width - right.width + 24)
            }
        }
        if model.topInset != inset { model.topInset = inset }
        if model.minWidth != width { model.minWidth = width }
    }

    private func keepOnScreen() {
        guard let p = panel else { return }
        if !p.isOnActiveSpace { p.orderFrontRegardless() }
    }

    /// The top centre of the screen: the notch's home.
    private func atTopCentre(_ mouse: NSPoint, _ screen: NSScreen) -> Bool {
        let f = screen.frame
        return mouse.y >= f.maxY - 5 && abs(mouse.x - f.midX) <= 170
    }

    private func notchRect() -> NSRect {
        guard let p = panel else { return .zero }
        let f = p.frame
        var s = NotchMetrics.size
        // While the page is up, at least as big as the page says it is (plus the strip, the camera cutout and the
        // padding), measured or not: the measurement can lag behind the page growing, and the notch must never fold
        // or let clicks through under him.
        if model.pageSize.height > 0, model.hover || model.pageOpen {
            s.width = max(s.width, model.pageSize.width + 28, model.minWidth)
            s.height = max(s.height, model.pageSize.height + model.topInset + 40)
        } else if model.hover, s == .zero {
            s = CGSize(width: max(model.minWidth, 340), height: model.topInset + 60)
        }
        return NSRect(x: f.midX - s.width / 2, y: f.maxY - s.height, width: s.width, height: s.height)
    }

    private func setHover(_ on: Bool) {
        guard model.hover != on else { return }
        model.hover = on
        // Folding up: if he typed in the notch, the keyboard goes back to the app he was in.
        if !on, panel?.isKeyWindow == true, let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier != ProcessInfo.processInfo.processIdentifier {
            _ = app.activate(options: [])
        }
        web?.evaluateJavaScript("window.notchHover && window.notchHover(\(on ? "true" : "false"))", completionHandler: nil)
    }

    private func watchMouse() {
        guard let p = panel, let screen = screenUnderMouse() else { return }
        let mouse = NSEvent.mouseLocation
        let now = Date()
        let rect = notchRect()
        let overNotch = (!rect.isEmpty && NSMouseInRect(mouse, rect.insetBy(dx: -16, dy: -16), false)) || (model.pagePointerAt.map { now.timeIntervalSince($0) < 1.2 } ?? false)
        if !model.hover {
            if atTopCentre(mouse, screen) || (overNotch && model.pageOpen) {
                if topSince == nil { topSince = now }
                if let s = topSince, now.timeIntervalSince(s) >= dwell {
                    topSince = nil
                    awaySince = nil
                    place()
                    setHover(true)
                }
            } else {
                topSince = nil
            }
        } else if overNotch || atTopCentre(mouse, screen) {
            awaySince = nil
        } else {
            if awaySince == nil { awaySince = now }
            if let a = awaySince, now.timeIntervalSince(a) >= linger { setHover(false) }
        }
        // Clicks reach the notch (its buttons, tap to talk); everywhere else they go to whatever is underneath.
        let through = rect.isEmpty || !NSMouseInRect(mouse, rect.insetBy(dx: -4, dy: -4), false)
        if p.ignoresMouseEvents != through { p.ignoresMouseEvents = through }
    }
}
