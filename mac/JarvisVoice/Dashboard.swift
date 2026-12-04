// The hidden board. Push the mouse against the right edge of the screen and it slides out: his threads (what each is
// doing, what needs him), Kanha's tickets, money, major code changes. Move away and it's gone. Nothing on screen
// otherwise, except a thin sliver on the edge when something wants a look.
//
// What it shows is the board the engine serves at /board (ui/board.html), in a web view, so this panel, the browser
// and the phone are the same thing. It also slides out by itself when Kai has put something up for him to look at
// (a picture it drew, the debrief when he's back): GET /api/look, every couple of seconds.
// It still reads GET /api/dashboard (every 3 seconds while open, every 30 while hidden) for the sliver's colour, and
// for the plain list it falls back to when the engine isn't answering.
// It's non-activating, so opening it never takes focus from what he's doing.

import AppKit
import SwiftUI
import WebKit

// MARK: - The payload (src/dashboard.ts)

struct DashRow: Decodable, Identifiable, Equatable {
    let id: String
    let text: String
    let sub: String?
    let level: String?
    let url: String?
}

struct DashRunning: Decodable, Identifiable, Equatable {
    let id: String
    let taskId: Int
    let text: String
    let sub: String?
    let minutes: Int
    let auto: Bool
}

struct DashNeed: Decodable, Identifiable, Equatable {
    let id: String
    let kind: String
    let text: String
    let sub: String?
    let level: String?
    let approvalId: String?
}

struct DashCompany: Decodable, Identifiable, Equatable {
    let key: String
    let name: String
    let level: String
    let rows: [DashRow]
    var id: String { key }
}

struct DashGroup: Decodable, Equatable {
    let level: String
    let rows: [DashRow]
}

struct DashData: Decodable, Equatable {
    let name: String
    let mood: String
    let now: [DashRunning]
    let queued: [DashRow]
    let needsYou: [DashNeed]
    let companies: [DashCompany]
    let money: DashGroup
    let system: DashGroup
    let fixes: [DashRow]
    let done: [DashRow]
    let learned: [String]
    let skills: Int
    let checkedAt: String?
}

// MARK: - Colours: the same meanings as the voice pill

enum DashColor {
    static let teal = Color(red: 0.25, green: 0.82, blue: 0.79)
    static let amber = Color(red: 0.95, green: 0.70, blue: 0.24)
    static let gold = Color(red: 0.91, green: 0.78, blue: 0.44)
    static let pink = Color(red: 0.93, green: 0.41, blue: 0.59)
    static let ok = Color(red: 0.30, green: 0.76, blue: 0.54)
    static let bad = Color(red: 1.0, green: 0.37, blue: 0.37)

    static func level(_ l: String?) -> Color {
        switch l {
        case "bad": return bad
        case "warn": return gold
        case "info": return teal
        case "ok": return ok
        case "run": return amber
        default: return Color.white.opacity(0.18)
        }
    }

    static func mood(_ m: String) -> Color {
        switch m {
        case "alert": return bad
        case "attention": return pink
        case "working": return amber
        default: return teal
        }
    }
}

// MARK: - Model

@MainActor
final class DashboardModel: ObservableObject {
    @Published var data: DashData?
    @Published var offline = false
    @Published var checking = false
    @Published var visible = false

    let base: String
    init(base: String) { self.base = base }

    /// The last "look at this" number seen from the engine (nil until the first answer, which only sets the baseline).
    private var look: Int?

    /// Has Kai put something up for him to look at since the last time this was asked?
    func peek() async -> Bool {
        guard let url = URL(string: base + "/api/look") else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2
        guard let (d, _) = try? await URLSession.shared.data(for: req),
              let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let seq = (o["seq"] as? NSNumber)?.intValue else { return false }
        defer { look = seq }
        guard let before = look else { return false }
        return seq > before
    }

    func refresh() async {
        guard let url = URL(string: base + "/api/dashboard") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 4
        do {
            let (d, _) = try await URLSession.shared.data(for: req)
            let decoded = try JSONDecoder().decode(DashData.self, from: d)
            if decoded != data { data = decoded }
            offline = false
        } catch {
            offline = true
        }
    }

    private func post(_ path: String, _ body: [String: Any], timeout: TimeInterval = 8) async -> Data? {
        guard let url = URL(string: base + path), let payload = try? JSONSerialization.data(withJSONObject: body) else { return nil }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = payload
        req.timeoutInterval = timeout
        return try? await URLSession.shared.data(for: req).0
    }

    func answer(_ approvalId: String, approve: Bool) async {
        _ = await post("/api/approve", ["id": approvalId, "approve": approve])
        await refresh()
    }

    func checkNow() async {
        checking = true
        if let d = await post("/api/checks/run", [:], timeout: 120), let decoded = try? JSONDecoder().decode(DashData.self, from: d) { data = decoded }
        checking = false
    }

    func openBoard() {
        if let url = URL(string: base + "/board") { NSWorkspace.shared.open(url) }
    }
}

// MARK: - Pieces

private struct Material: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.material = .hudWindow
        v.blendingMode = .behindWindow
        v.state = .active
        return v
    }
    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {}
}

/// Answers on press: the feedback is there before the click has finished.
private struct PressStyle: ButtonStyle {
    var tint: Color = Color.white.opacity(0.1)
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12, weight: .semibold))
            .padding(.horizontal, 11)
            .padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tint.opacity(configuration.isPressed ? 0.75 : 1)))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.white.opacity(0.14)))
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
    }
}

private struct RowView: View {
    let text: String
    let sub: String?
    let level: String?
    var trailing: String? = nil
    var url: String? = nil
    @State private var hover = false

    private var link: URL? {
        guard let url, let u = URL(string: url), ["http", "https"].contains(u.scheme?.lowercased() ?? "") else { return nil }
        return u
    }

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            Capsule().fill(DashColor.level(level)).frame(width: 3).frame(minHeight: 16)
            VStack(alignment: .leading, spacing: 1) {
                Text(text)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundColor(.white.opacity(0.95))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                if let sub, !sub.isEmpty {
                    Text(sub)
                        .font(.system(size: 11.5))
                        .foregroundColor(.white.opacity(0.6))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 4)
            if let trailing {
                Text(trailing).font(.system(size: 11.5).monospacedDigit()).foregroundColor(.white.opacity(0.6))
            }
        }
        .padding(.vertical, 5)
        .padding(.horizontal, 6)
        .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.white.opacity(hover && link != nil ? 0.07 : 0)))
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .onTapGesture { if let link { NSWorkspace.shared.open(link) } }
    }
}

private struct Section<Content: View>: View {
    let title: String
    var pill: (String, Color)? = nil
    var hot = false
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.system(size: 12, weight: .semibold)).foregroundColor(.white.opacity(0.72))
                Spacer()
                if let pill {
                    Text(pill.0).font(.system(size: 10.5, weight: .semibold)).foregroundColor(pill.1)
                }
            }
            .padding(.horizontal, 6)
            content()
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(hot ? DashColor.pink.opacity(0.12) : Color.white.opacity(0.045)))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(hot ? DashColor.pink.opacity(0.35) : Color.white.opacity(0.06)))
    }
}

private func pill(_ level: String) -> (String, Color) {
    switch level {
    case "bad": return ("Broken", DashColor.bad)
    case "warn": return ("Attention", DashColor.gold)
    case "info": return ("Open items", Color.white.opacity(0.6))
    default: return ("Clear", DashColor.ok)
    }
}

private func since(_ iso: String?) -> String {
    guard let iso else { return "" }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard let d = f.date(from: iso) else { return "" }
    let m = Int(Date().timeIntervalSince(d) / 60)
    if m < 1 { return "checked just now" }
    return m < 60 ? "checked \(m)m ago" : "checked \(m / 60)h ago"
}

private func minutes(_ m: Int) -> String { m < 60 ? "\(m)m" : "\(m / 60)h \(m % 60)m" }

// MARK: - The panel's content

struct DashboardView: View {
    @ObservedObject var model: DashboardModel
    var solid = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency

    private var asks: [DashNeed] { model.data?.needsYou.filter { $0.kind != "connect" } ?? [] }

    private var headline: String {
        guard let d = model.data else { return model.offline ? "Engine isn't answering." : "Looking…" }
        var parts: [String] = []
        let broken = d.companies.filter { $0.level == "bad" }.map(\.name)
        if !broken.isEmpty { parts.append(broken.joined(separator: " and ") + " on fire.") }
        if !asks.isEmpty { parts.append("\(asks.count) need\(asks.count == 1 ? "s" : "") you.") }
        if !d.now.isEmpty { parts.append("\(d.now.count) running.") }
        return parts.isEmpty ? "All clear." : parts.joined(separator: " ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 8) { sections }
                    .padding(.bottom, 4)
            }
        }
        .padding(12)
        .frame(width: DashboardPanel.width)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(
            ZStack {
                if solid { Color(red: 0.07, green: 0.09, blue: 0.19) } else { Material() }
                LinearGradient(colors: [DashColor.mood(model.data?.mood ?? "quiet").opacity(0.2), .clear], startPoint: .top, endPoint: .init(x: 0.5, y: 0.3))
            }
        )
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.white.opacity(0.13)))
        .environment(\.colorScheme, .dark)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Circle().fill(DashColor.mood(model.data?.mood ?? "quiet")).frame(width: 7, height: 7)
                Text([model.data?.name ?? "Kai", since(model.data?.checkedAt)].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundColor(.white.opacity(0.6))
                Spacer()
                Button(model.checking ? "Checking…" : "Check") { Task { await model.checkNow() } }
                    .buttonStyle(PressStyle()).disabled(model.checking)
                Button("Board") { model.openBoard() }.buttonStyle(PressStyle())
            }
            Text(headline)
                .font(.system(size: 23, weight: .bold))
                .tracking(-0.5)
                .foregroundColor(.white)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 6)
        .padding(.top, 2)
    }

    @ViewBuilder private var sections: some View {
        if let d = model.data {
            if !asks.isEmpty {
                Section(title: "Needs you", hot: true) {
                    ForEach(asks) { n in
                        VStack(alignment: .leading, spacing: 4) {
                            RowView(text: n.text, sub: n.sub, level: n.level)
                            if let id = n.approvalId {
                                HStack(spacing: 6) {
                                    Button("Approve") { Task { await model.answer(id, approve: true) } }
                                        .buttonStyle(PressStyle(tint: DashColor.ok.opacity(0.35)))
                                    Button("Don't") { Task { await model.answer(id, approve: false) } }
                                        .buttonStyle(PressStyle())
                                }
                                .padding(.leading, 18)
                                .padding(.bottom, 3)
                            }
                        }
                    }
                }
            }
            Section(title: "Running") {
                if d.now.isEmpty && d.queued.isEmpty { empty("Nothing running.") }
                ForEach(d.now) { n in
                    RowView(text: n.text, sub: [n.auto ? "On its own" : nil, n.sub].compactMap { $0 }.joined(separator: " · "), level: "run", trailing: minutes(n.minutes))
                }
                ForEach(d.queued) { q in RowView(text: q.text, sub: "Queued", level: nil) }
            }
            ForEach(d.companies.filter { $0.key != "clients" || !$0.rows.isEmpty }) { c in
                Section(title: c.name, pill: pill(c.level)) {
                    if c.rows.isEmpty { empty("No open tickets, PRs or failures.") }
                    ForEach(c.rows) { r in RowView(text: r.text, sub: r.sub, level: r.level, url: r.url) }
                }
            }
            Section(title: "Money", pill: pill(d.money.level)) {
                if d.money.rows.isEmpty { empty("Nothing connected yet.") }
                ForEach(d.money.rows) { r in RowView(text: r.text, sub: r.sub, level: r.level) }
            }
            Section(title: "\(d.name) itself", pill: pill(d.system.level)) {
                if d.system.rows.isEmpty && d.fixes.isEmpty { empty("Healthy.") }
                ForEach(d.system.rows) { r in RowView(text: r.text, sub: r.sub, level: r.level) }
                ForEach(d.fixes) { r in RowView(text: r.text, sub: r.sub, level: r.level) }
            }
            if !d.done.isEmpty {
                Section(title: "Done lately") {
                    ForEach(d.done) { r in RowView(text: r.text, sub: r.sub, level: "ok") }
                }
            }
            if !d.learned.isEmpty {
                Section(title: "Learned") {
                    ForEach(d.learned, id: \.self) { l in RowView(text: l, sub: nil, level: "info") }
                }
            }
            let connect = d.needsYou.filter { $0.kind == "connect" }
            if !connect.isEmpty {
                Section(title: "Not connected yet") {
                    ForEach(connect) { n in RowView(text: n.text.replacingOccurrences(of: "Connect ", with: ""), sub: n.sub, level: nil) }
                }
            }
        }
    }

    private func empty(_ s: String) -> some View {
        Text(s).font(.system(size: 12)).foregroundColor(.white.opacity(0.45)).padding(.horizontal, 6).padding(.vertical, 4)
    }
}

// MARK: - The board, as the engine serves it

/// A web view that takes a click even though the panel never becomes the key window.
private final class PanelWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// Shows /board?panel=1. Anything that leads out of the panel (a thread opened in full, a pull request, the second
/// page) opens in his browser, and the panel stays the panel.
private struct BoardWeb: NSViewRepresentable {
    let base: String
    let visible: Bool

    final class Coordinator: NSObject, WKNavigationDelegate {
        var loaded = false
        var triedAt = Date.distantPast

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
                decisionHandler(.allow)
                return
            }
            let main = navigationAction.targetFrame?.isMainFrame ?? true
            let isPanel = url.path == "/board" && (url.query ?? "").contains("panel=1")
            if main && !isPanel {
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded = true }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { loaded = false }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { loaded = false }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> WKWebView {
        let v = PanelWebView(frame: .zero, configuration: WKWebViewConfiguration())
        v.navigationDelegate = context.coordinator
        v.setValue(false, forKey: "drawsBackground")
        load(v, context.coordinator)
        return v
    }

    func updateNSView(_ v: WKWebView, context: Context) {
        // The engine was down when the panel last tried: try again when he opens it (not more than every few seconds).
        let c = context.coordinator
        if visible && !c.loaded && !v.isLoading && Date().timeIntervalSince(c.triedAt) > 3 { load(v, c) }
    }

    private func load(_ v: WKWebView, _ c: Coordinator) {
        guard let url = URL(string: base + "/board?panel=1") else { return }
        c.triedAt = Date()
        v.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6))
    }
}

/// The panel's content: the board. When the engine isn't answering (or `defaults write com.krishna.jarvis.voice
/// nativePanel -bool true`), the plain list instead.
private struct BoardPanelView: View {
    @ObservedObject var model: DashboardModel
    private let native = UserDefaults.standard.bool(forKey: "nativePanel")

    var body: some View {
        if native || model.offline {
            DashboardView(model: model)
        } else {
            // Frosted glass under the page (the page itself is see-through in the panel), rounded like a macOS sheet.
            BoardWeb(base: model.base, visible: model.visible)
                .frame(width: DashboardPanel.width)
                .frame(maxHeight: .infinity)
                .background(Material())
                .background(Color.black.opacity(0.28))
                .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.white.opacity(0.12), lineWidth: 1))
        }
    }
}

/// The panel's content, at rest. It doesn't move itself any more: the slide is a spring on the layer it's drawn into
/// (DashboardPanel.slide), which the window server runs. As a SwiftUI offset, every frame of the slide was a layout
/// pass on the main thread with a web view inside it, and it dropped frames whenever the page was busy.
private struct DashboardHost: View {
    @ObservedObject var model: DashboardModel

    var body: some View {
        BoardPanelView(model: model)
            .shadow(color: .black.opacity(0.35), radius: 14, x: -2, y: 4)
            .padding(DashboardPanel.gutter)
    }
}

// MARK: - The window, the edge, and the mouse

@MainActor
final class DashboardPanel: NSObject {
    static let shared = DashboardPanel()
    static let width: CGFloat = 400
    static let gutter: CGFloat = 10

    private var model: DashboardModel!
    private var panel: NSPanel!
    /// The view the content is drawn into; the slide moves its layer.
    private var stage: NSView?
    private var sliver: NSPanel!
    private var tick: Timer?
    private var mouseMonitors: [Any] = []
    private var pollTask: Task<Void, Never>?
    private var edgeSince: Date?
    private var awaySince: Date?
    private var pinned = false
    /// Kai put something up: the panel stays out until then, whatever the mouse is doing.
    private var presentedUntil: Date?

    /// How long the mouse has to rest on the edge. Long enough that passing through doesn't open it.
    private let dwell: TimeInterval = 0.22
    private let linger: TimeInterval = 0.35

    func start(base: String) {
        guard panel == nil else { return }
        model = DashboardModel(base: base)

        panel = makeContentPanel()
        sliver = makeSliver()

        tick = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.watchMouse() }
        }
        RunLoop.main.add(tick!, forMode: .common)
        // The timer alone looked ten times a second, so the panel answered the edge up to a tenth of a second late, and
        // unevenly. The mouse moving now tells it directly; the timer is left for what happens while the mouse is still.
        let moved: (NSEvent) -> Void = { [weak self] _ in MainActor.assumeIsolated { self?.watchMouse() } }
        if let g = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved], handler: moved) { mouseMonitors.append(g) }
        if let l = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved], handler: { e in moved(e); return e }) { mouseMonitors.append(l) }

        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.model.refresh()
                self.updateSliver()
                let seconds: UInt64 = self.model.visible ? 3 : 30
                // Short naps, so opening the panel refreshes it straight away. Every other second: has Kai put
                // something up for him to look at?
                for i in 0..<(seconds * 2) {
                    try? await Task.sleep(nanoseconds: 500_000_000)
                    if self.model.visible && seconds == 30 { break }
                    if i % 4 == 3, await self.model.peek() {
                        self.present()
                        break
                    }
                }
            }
        }

        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.updateSliver() }
        }
        for name in [NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.didWakeNotification] {
            NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.keepOnThisDesktop() }
            }
        }
    }

    private func makeContentPanel() -> NSPanel {
        let p = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.isFloatingPanel = true
        p.level = .statusBar
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        p.backgroundColor = .clear
        p.isOpaque = false
        p.hasShadow = false
        p.hidesOnDeactivate = false
        p.becomesKeyOnlyIfNeeded = true
        p.sharingType = .none // money and tickets stay out of screen shares, recordings and Kai's own screenshots
        // The content sits in its own layer inside a plain container, so the slide can move that layer without touching
        // the window's.
        let container = NSView()
        container.wantsLayer = true
        let host = NSHostingView(rootView: DashboardHost(model: model))
        host.wantsLayer = true
        host.frame = container.bounds
        host.autoresizingMask = [.width, .height]
        container.addSubview(host)
        p.contentView = container
        stage = host
        return p
    }

    /// How far the content travels: its own width, the gutters, and a little more so the shadow clears the edge.
    private static let travel = width + gutter * 2 + 4

    /// Slide the content in from the edge, or back out. A critically damped spring that the window server runs, so it
    /// keeps its frame rate whatever the main thread is doing, and reversing mid-slide starts from wherever it is.
    /// Reduced motion gets a short fade instead.
    private func slide(open: Bool) {
        guard let layer = stage?.layer else { return }
        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        // Where it is right now only matters while a slide is attached (mid-move, or held closed); otherwise it's at rest.
        let shown = layer.animation(forKey: "slide") != nil ? layer.presentation() : nil
        let anim: CABasicAnimation
        if reduce {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = shown?.opacity ?? (open ? 0 : 1)
            fade.toValue = open ? 1 : 0
            fade.duration = 0.12
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            anim = fade
        } else {
            let spring = CASpringAnimation(keyPath: "transform.translation.x")
            let at = (shown?.value(forKeyPath: "transform.translation.x") as? NSNumber).map { CGFloat(truncating: $0) }
            spring.fromValue = at ?? (open ? Self.travel : 0)
            spring.toValue = open ? 0 : Self.travel
            spring.mass = 1
            spring.stiffness = 340
            spring.damping = 2 * sqrt(340) // critical: no overshoot past the edge
            spring.duration = spring.settlingDuration
            anim = spring
        }
        // Closed, it holds where it ended (off screen) until the window is taken away; open, it ends at rest.
        anim.fillMode = .forwards
        anim.isRemovedOnCompletion = open
        layer.removeAnimation(forKey: "slide")
        layer.add(anim, forKey: "slide")
    }

    private func makeSliver() -> NSPanel {
        let s = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        s.level = .statusBar
        s.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        s.backgroundColor = .clear
        s.isOpaque = false
        s.hasShadow = false
        s.ignoresMouseEvents = true
        s.hidesOnDeactivate = false
        s.sharingType = .none
        s.contentView = NSView()
        s.contentView?.wantsLayer = true
        s.contentView?.layer?.cornerRadius = 2
        return s
    }

    /// Windows can fall off a desktop while the app runs, and only a new window brings them back. See AppDelegate.keepPillOnThisDesktop.
    private func keepOnThisDesktop() {
        if model.visible, !panel.isOnActiveSpace {
            let frame = panel.frame
            let old = panel
            panel = makeContentPanel()
            panel.setFrame(frame, display: true)
            panel.orderFrontRegardless()
            old?.orderOut(nil)
            old?.contentView = nil
        }
        if sliver.isVisible, !sliver.isOnActiveSpace {
            let old = sliver
            sliver = makeSliver()
            old?.orderOut(nil)
            updateSliver()
        }
    }

    /// Kai drew something, or he's just back: slide out on its own, without taking focus, and stay a while.
    private func present() {
        presentedUntil = Date().addingTimeInterval(25)
        if !model.visible { show(on: screenUnderMouse() ?? NSScreen.main) }
    }

    /// From the menu bar: open and stay open until asked again.
    func toggle() {
        if model.visible {
            pinned = false
            hide()
        } else {
            pinned = true
            show(on: screenUnderMouse() ?? NSScreen.main)
        }
    }

    /// Against the wall, away from the corners (hot corners, the menu bar), and not mid-drag.
    nonisolated static func isOnEdge(_ m: NSPoint, of screen: NSRect, pressedButtons: Int) -> Bool {
        m.x >= screen.maxX - 2 && m.y > screen.minY + 60 && m.y < screen.maxY - 40 && pressedButtons == 0
    }

    private func screenUnderMouse() -> NSScreen? {
        let m = NSEvent.mouseLocation
        return NSScreen.screens.first { NSMouseInRect(m, $0.frame, false) } ?? NSScreen.screens.first { $0.frame.insetBy(dx: -2, dy: -2).contains(m) }
    }

    private func watchMouse() {
        let m = NSEvent.mouseLocation
        guard let screen = screenUnderMouse() else { return }
        let f = screen.frame
        if model.visible {
            if pinned { return }
            if let until = presentedUntil {
                if Date() < until { return }
                presentedUntil = nil
            }
            let area = panel.frame.insetBy(dx: -20, dy: -20)
            if area.contains(m) {
                awaySince = nil
            } else if let a = awaySince {
                if Date().timeIntervalSince(a) >= linger { hide() }
            } else {
                awaySince = Date()
            }
            return
        }
        if !Self.isOnEdge(m, of: f, pressedButtons: NSEvent.pressedMouseButtons) {
            edgeSince = nil
            return
        }
        if let e = edgeSince {
            if Date().timeIntervalSince(e) >= dwell { show(on: screen) }
        } else {
            edgeSince = Date()
            // A mouse resting on the edge sends nothing more: look again the moment the dwell is up.
            DispatchQueue.main.asyncAfter(deadline: .now() + dwell + 0.01) { [weak self] in
                MainActor.assumeIsolated { self?.watchMouse() }
            }
        }
    }

    private func show(on screen: NSScreen?) {
        guard let screen else { return }
        let v = screen.visibleFrame
        let w = Self.width + Self.gutter * 2
        panel.setFrame(NSRect(x: v.maxX - w, y: v.minY, width: w, height: v.height), display: true)
        panel.orderFrontRegardless()
        model.visible = true
        slide(open: true)
        keepOnThisDesktop()
        edgeSince = nil
        awaySince = nil
        sliver.orderOut(nil)
        Task { await model.refresh() }
    }

    private func hide() {
        model.visible = false
        slide(open: false)
        awaySince = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { [weak self] in
            guard let self, !self.model.visible else { return }
            self.panel.orderOut(nil)
            self.updateSliver()
        }
    }

    /// The only thing on screen when it's closed, and only when something wants a look.
    private func updateSliver() {
        let mood = model.data?.mood ?? "quiet"
        guard !model.visible, mood != "quiet", let screen = NSScreen.main ?? NSScreen.screens.first else {
            sliver.orderOut(nil)
            return
        }
        let f = screen.frame
        sliver.setFrame(NSRect(x: f.maxX - 3, y: f.midY - 60, width: 3, height: 120), display: true)
        let c = NSColor(DashColor.mood(mood)).withAlphaComponent(mood == "working" ? 0.45 : 0.9)
        sliver.contentView?.layer?.backgroundColor = c.cgColor
        sliver.orderFrontRegardless()
    }
}
