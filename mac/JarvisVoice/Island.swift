// The island: rest the mouse at the top centre of the screen and the pill's black capsule opens into four short lists:
// what needs him, what's running, what's done, and what Kai found worth doing. Every row has a ✕ to clear it; a row
// waiting on his yes has Yes and No; an idea has Do it. Move the mouse away and it folds back up.
//
// What's on it comes from the engine: GET /api/island (src/island.ts). The buttons answer through POST
// /api/island/clear, /api/island/do and /api/approve, the same as the board, so answering anywhere clears it everywhere.

import AppKit
import SwiftUI

struct IslandCounts: Decodable, Equatable {
    let need: Int
    let run: Int
    let done: Int
    let idea: Int
}

struct IslandRow: Decodable, Identifiable, Equatable {
    let id: String
    let group: String
    let text: String
    let sub: String?
    let act: String
    let ref: String?
    let tone: String
    let minutes: Int?
}

struct IslandData: Decodable, Equatable {
    let counts: IslandCounts
    let rows: [IslandRow]
}

@MainActor
final class IslandModel: ObservableObject {
    @Published var data: IslandData?
    @Published var busy: String?
    let base: String

    init(base: String) { self.base = base }

    func refresh() async {
        guard let url = URL(string: base + "/api/island") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 3
        guard let (body, resp) = try? await URLSession.shared.data(for: req),
              let r = resp as? HTTPURLResponse, r.statusCode == 200,
              let d = try? JSONDecoder().decode(IslandData.self, from: body) else { return }
        if d != data { data = d }
    }

    private func post(_ path: String, _ payload: [String: Any]) async {
        guard let url = URL(string: base + path) else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 15
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        _ = try? await URLSession.shared.data(for: req)
    }

    /// Take a row off the list straight away; the engine catches up.
    private func drop(_ row: IslandRow) {
        guard let d = data else { return }
        data = IslandData(counts: d.counts, rows: d.rows.filter { $0.id != row.id })
    }

    func clear(_ row: IslandRow) {
        busy = row.id
        Task {
            await post("/api/island/clear", ["id": row.id])
            drop(row)
            busy = nil
            await refresh()
        }
    }

    func approve(_ row: IslandRow, yes: Bool) {
        busy = row.id
        Task {
            await post("/api/approve", ["id": row.ref ?? row.id, "approve": yes])
            drop(row)
            busy = nil
            await refresh()
        }
    }

    func doIt(_ row: IslandRow) {
        busy = row.id
        Task {
            await post("/api/island/do", ["id": row.id])
            drop(row)
            busy = nil
            await refresh()
        }
    }

    func open(_ row: IslandRow) {
        if let url = URL(string: base + "/board") { NSWorkspace.shared.open(url) }
    }
}

enum IslandTone {
    static func color(_ tone: String) -> Color {
        switch tone {
        case "red": return Board.red
        case "violet": return Board.violet
        case "green": return Board.green
        case "blue": return Board.blue
        default: return Color(red: 1.0, green: 0.776, blue: 0.0) // amber #ffc600
        }
    }
}

struct IslandView: View {
    @ObservedObject var m: IslandModel

    private let groups: [(key: String, title: String)] = [("need", "Needs you"), ("run", "Running"), ("done", "Done"), ("idea", "Worth doing")]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if let d = m.data, !d.rows.isEmpty {
                ForEach(groups, id: \.key) { g in
                    let rows = d.rows.filter { $0.group == g.key }
                    if !rows.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(g.title.uppercased())
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundColor(Board.dim)
                            ForEach(rows) { row in
                                IslandRowView(row: row, m: m)
                            }
                        }
                    }
                }
            } else if m.data != nil {
                HStack(spacing: 8) {
                    Circle().fill(Board.green).frame(width: 8, height: 8)
                    Text("All clear").font(.system(size: 13, weight: .medium)).foregroundColor(Board.text)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .frame(width: IslandPanel.width, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 22, style: .continuous).fill(Board.ink))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(Color.white.opacity(0.08), lineWidth: 1))
        .shadow(color: Color.black.opacity(0.45), radius: 16, x: 0, y: 8)
        .frame(width: IslandPanel.size.width, height: IslandPanel.size.height, alignment: .top)
        .environment(\.colorScheme, .dark)
        .animation(.spring(response: 0.32, dampingFraction: 0.85), value: m.data)
    }

    /// One line of dots: how many need him, run, are done, and are worth doing.
    private var header: some View {
        HStack(spacing: 14) {
            if let c = m.data?.counts {
                count(c.need, "need you", "red")
                count(c.run, "running", "violet")
                count(c.done, "done", "green")
                if c.idea > 0 { count(c.idea, "ideas", "amber") }
            } else {
                Text("Loading…").font(.system(size: 12)).foregroundColor(Board.dim)
            }
            Spacer(minLength: 0)
        }
    }

    private func count(_ n: Int, _ word: String, _ tone: String) -> some View {
        HStack(spacing: 5) {
            Circle().fill(n > 0 ? IslandTone.color(tone) : Board.off).frame(width: 7, height: 7)
            Text("\(n) \(word)")
                .font(.system(size: 12, weight: .semibold, design: .rounded))
                .foregroundColor(n > 0 ? Board.text : Board.dim)
        }
    }
}

struct IslandRowView: View {
    let row: IslandRow
    @ObservedObject var m: IslandModel
    @State private var hover = false

    var body: some View {
        let working = m.busy == row.id
        HStack(alignment: .top, spacing: 9) {
            Circle()
                .fill(IslandTone.color(row.tone))
                .frame(width: 8, height: 8)
                .padding(.top, 5)
            VStack(alignment: .leading, spacing: 2) {
                Text(row.text)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundColor(Board.text)
                    .lineLimit(2)
                if let sub = row.sub, !sub.isEmpty {
                    Text(sub)
                        .font(.system(size: 11.5))
                        .foregroundColor(Board.dim)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 6)
            actions(working)
        }
        .padding(.vertical, 5)
        .padding(.horizontal, 8)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(hover ? 0.07 : 0.0)))
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .opacity(working ? 0.5 : 1)
    }

    @ViewBuilder
    private func actions(_ working: Bool) -> some View {
        if row.act == "approve" {
            HStack(spacing: 6) {
                Button("No") { m.approve(row, yes: false) }.buttonStyle(AskButton(kind: .secondary))
                Button("Yes") { m.approve(row, yes: true) }.buttonStyle(AskButton(kind: .primary(Board.green)))
            }
            .disabled(working)
        } else if row.act == "idea" {
            HStack(spacing: 4) {
                Button("Do it") { m.doIt(row) }.buttonStyle(AskButton(kind: .primary(IslandTone.color("amber"))))
                clearButton
            }
            .disabled(working)
        } else if row.act == "open" {
            Button("Open") { m.open(row) }.buttonStyle(AskButton(kind: .secondary)).disabled(working)
        } else if row.group != "run" {
            clearButton.opacity(hover ? 1 : 0.35).disabled(working)
        }
    }

    private var clearButton: some View {
        Button(action: { m.clear(row) }) {
            Image(systemName: "xmark")
                .font(.system(size: 10, weight: .bold))
                .foregroundColor(Board.dim)
                .frame(width: 22, height: 22)
                .background(Circle().fill(Color.white.opacity(0.08)))
        }
        .buttonStyle(.plain)
        .help("Clear this")
    }
}

/// A borderless panel that takes clicks without taking focus from his app.
private final class IslandWindow: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class IslandPanel: NSObject {
    static let shared = IslandPanel()
    static let width: CGFloat = 440
    static let size = CGSize(width: 470, height: 560)

    private var panel: IslandWindow?
    private var model: IslandModel?
    private var tick: Timer?
    private var monitors: [Any] = []
    private var poll: Task<Void, Never>?
    private var topSince: Date?
    private var awaySince: Date?
    private var shown = false
    /// Whether the pill is down (the island then sits under it).
    private var pillUp: () -> Bool = { false }

    /// How long the mouse rests at the top centre before it opens, and how long it can wander off before it closes.
    private let dwell: TimeInterval = 0.25
    private let linger: TimeInterval = 0.45

    func start(base: String, pillUp: @escaping () -> Bool) {
        guard panel == nil else { return }
        self.pillUp = pillUp
        let m = IslandModel(base: base)
        model = m
        let p = IslandWindow(contentRect: NSRect(origin: .zero, size: IslandPanel.size),
                             styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
                             backing: .buffered, defer: false)
        p.level = .statusBar
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.hidesOnDeactivate = false
        p.becomesKeyOnlyIfNeeded = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        p.sharingType = .none // money and customers stay out of screen shares
        let host = NSHostingView(rootView: IslandView(m: m))
        host.frame = NSRect(origin: .zero, size: IslandPanel.size)
        p.contentView = host
        panel = p

        let t = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.watchMouse() }
        }
        RunLoop.main.add(t, forMode: .common)
        tick = t
        let moved: (NSEvent) -> Void = { [weak self] _ in MainActor.assumeIsolated { self?.watchMouse() } }
        if let g = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved], handler: moved) { monitors.append(g) }
        if let l = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved], handler: { e in moved(e); return e }) { monitors.append(l) }

        poll = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let m = self.model else { return }
                await m.refresh()
                // Open: every two seconds. Closed: every twenty, so it opens on fresh lists.
                let wait: UInt64 = self.shown ? 2_000_000_000 : 20_000_000_000
                try? await Task.sleep(nanoseconds: wait)
            }
        }
    }

    private func screenUnderMouse() -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        return NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
    }

    /// The top centre of the screen: the menu bar's middle third, where the notch and the pill are.
    private func atTopCentre(_ mouse: NSPoint, _ screen: NSScreen) -> Bool {
        let f = screen.frame
        return mouse.y >= f.maxY - 6 && abs(mouse.x - f.midX) <= 180
    }

    private func watchMouse() {
        guard let p = panel, let screen = screenUnderMouse() else { return }
        let mouse = NSEvent.mouseLocation
        let now = Date()
        if !shown {
            if atTopCentre(mouse, screen) {
                if topSince == nil { topSince = now }
                if let s = topSince, now.timeIntervalSince(s) >= dwell { show(on: screen) }
            } else {
                topSince = nil
            }
            return
        }
        // Open: stay while the mouse is over the island (or back at the top centre), fold up once it's been away a moment.
        let inside = NSMouseInRect(mouse, p.frame.insetBy(dx: -12, dy: -12), false) || atTopCentre(mouse, screen)
        if inside {
            awaySince = nil
        } else {
            if awaySince == nil { awaySince = now }
            if let a = awaySince, now.timeIntervalSince(a) >= linger { hide() }
        }
    }

    private func show(on screen: NSScreen) {
        guard let p = panel else { return }
        shown = true
        topSince = nil
        awaySince = nil
        let vf = screen.visibleFrame
        let drop: CGFloat = pillUp() ? 52 : 4
        let origin = NSPoint(x: (vf.midX - IslandPanel.size.width / 2).rounded(), y: (vf.maxY - IslandPanel.size.height - drop).rounded())
        p.setFrameOrigin(origin)
        p.alphaValue = 0
        p.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.16
            p.animator().alphaValue = 1
        }
        Task { [weak self] in await self?.model?.refresh() }
    }

    private func hide() {
        guard let p = panel, shown else { return }
        shown = false
        awaySince = nil
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.14
            p.animator().alphaValue = 0
        }, completionHandler: {
            MainActor.assumeIsolated {
                if !self.shown { p.orderOut(nil) }
            }
        })
    }
}
