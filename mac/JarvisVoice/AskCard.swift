// The card that comes up when Kai needs him. Only two things ever do: a sign-in (the button opens that exact page in
// Kai's own browser; he signs in, closes the window, and the work carries on by itself) and a yes (money moving,
// deleting data, a step a task is holding for him). It sits at the top right of the screen like a notification, never
// takes focus from what he's doing, and goes away the moment it's answered. "Later" hides that one for half an hour.
//
// What's on it comes from the engine: GET /api/asks (src/board.ts asksNow), every couple of seconds. The buttons
// answer through POST /api/approve, the same as the board and the phone, so answering anywhere clears it everywhere.

import AppKit
import SwiftUI

struct AskItem: Decodable, Identifiable, Equatable {
    let id: String
    let kind: String
    let title: String
    let text: String
    let sub: String
    let host: String?
    let thread: Int?
}

@MainActor
final class AskModel: ObservableObject {
    @Published var items: [AskItem] = []
    @Published var busy: String?
    @Published var note: String?
    private var snoozed: [String: Date] = [:]
    let base: String

    init(base: String) { self.base = base }

    var current: AskItem? { items.first }

    func refresh() async {
        guard let url = URL(string: base + "/api/asks") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 3
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              let r = resp as? HTTPURLResponse, r.statusCode == 200,
              let list = try? JSONDecoder().decode([AskItem].self, from: data) else { return }
        let now = Date()
        snoozed = snoozed.filter { $0.value > now }
        let shown = list.filter { snoozed[$0.id] == nil }
        if shown != items { items = shown }
    }

    func answer(_ item: AskItem, yes: Bool) {
        busy = item.id
        Task {
            defer { busy = nil }
            guard let url = URL(string: base + "/api/approve") else { return }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.timeoutInterval = 15
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: ["id": item.id, "approve": yes])
            _ = try? await URLSession.shared.data(for: req)
            if item.kind == "signin" && yes {
                // The window is opening; keep the card off until he's done with it.
                snoozed[item.id] = Date().addingTimeInterval(15 * 60)
                note = "Sign in, then close the window."
                Task { try? await Task.sleep(nanoseconds: 4_000_000_000); self.note = nil }
            }
            items.removeAll { $0.id == item.id }
            await refresh()
        }
    }

    func later(_ item: AskItem) {
        snoozed[item.id] = Date().addingTimeInterval(30 * 60)
        items.removeAll { $0.id == item.id }
    }

    /// The thread on the board, for "what is this about?".
    func open(_ item: AskItem) {
        let path = item.thread.map { "/board#t=\($0)" } ?? "/board"
        if let url = URL(string: base + path) { NSWorkspace.shared.open(url) }
    }
}

struct AskCardView: View {
    @ObservedObject var m: AskModel

    var body: some View {
        VStack(alignment: .trailing, spacing: 8) {
            if let item = m.current {
                card(item)
                    .id(item.id)
                    .transition(.asymmetric(insertion: .move(edge: .trailing).combined(with: .opacity),
                                            removal: .opacity.combined(with: .scale(scale: 0.96))))
            } else if let note = m.note {
                Text(note)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(.regularMaterial, in: Capsule())
                    .transition(.opacity)
            }
            Spacer(minLength: 0)
        }
        .frame(width: AskPanel.size.width, height: AskPanel.size.height, alignment: .topTrailing)
        .animation(.spring(response: 0.42, dampingFraction: 0.86), value: m.current?.id)
        .animation(.easeInOut(duration: 0.2), value: m.note)
        .environment(\.colorScheme, .dark)
    }

    private func icon(_ kind: String) -> (String, Color) {
        switch kind {
        case "signin": return ("person.badge.key.fill", Color(red: 0.35, green: 0.62, blue: 1.0))
        case "money": return ("creditcard.fill", Color(red: 0.2, green: 0.82, blue: 0.5))
        case "delete": return ("trash.fill", Color(red: 1.0, green: 0.42, blue: 0.38))
        default: return ("checkmark.shield.fill", Color(red: 1.0, green: 0.72, blue: 0.25))
        }
    }

    private func card(_ item: AskItem) -> some View {
        let (symbol, tint) = icon(item.kind)
        let working = m.busy == item.id
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tint.opacity(0.18))
                    Image(systemName: symbol).font(.system(size: 17, weight: .semibold)).foregroundStyle(tint)
                }
                .frame(width: 38, height: 38)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text("KAI NEEDS YOU").font(.system(size: 10.5, weight: .semibold)).tracking(0.6).foregroundStyle(.secondary)
                        if m.items.count > 1 {
                            Text("1 of \(m.items.count)").font(.system(size: 10.5, weight: .medium)).foregroundStyle(.tertiary)
                        }
                    }
                    Text(item.title).font(.system(size: 15, weight: .semibold)).foregroundStyle(.primary).lineLimit(2)
                    Text(item.text).font(.system(size: 12.5)).foregroundStyle(.secondary).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    Button { m.open(item) } label: {
                        Text(item.sub).font(.system(size: 11.5)).foregroundStyle(.tertiary).lineLimit(1).underline(false)
                    }
                    .buttonStyle(.plain)
                    .help("Open the thread on the board")
                }
                Spacer(minLength: 0)
            }
            HStack(spacing: 8) {
                Button("Later") { m.later(item) }
                    .buttonStyle(AskButton(kind: .quiet))
                Spacer(minLength: 0)
                if item.kind == "signin" {
                    Button { m.answer(item, yes: true) } label: { Label(working ? "Opening…" : "Sign in", systemImage: "arrow.up.right.square") }
                        .buttonStyle(AskButton(kind: .primary(tint)))
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button(item.kind == "money" ? "Don't pay" : "Decline") { m.answer(item, yes: false) }
                        .buttonStyle(AskButton(kind: .secondary))
                    Button(working ? "Working…" : (item.kind == "money" ? "Approve payment" : "Approve")) { m.answer(item, yes: true) }
                        .buttonStyle(AskButton(kind: .primary(tint)))
                }
            }
            .disabled(working)
        }
        .padding(14)
        .frame(width: AskPanel.size.width - 2 * AskPanel.inset)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(Color.black.opacity(0.35)))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.white.opacity(0.12), lineWidth: 1))
        .shadow(color: .black.opacity(0.35), radius: 18, x: 0, y: 8)
        .padding(AskPanel.inset)
    }
}

struct AskButton: ButtonStyle {
    enum Kind { case primary(Color), secondary, quiet }
    let kind: Kind

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed
        return configuration.label
            .font(.system(size: 12.5, weight: .semibold))
            .padding(.horizontal, 13)
            .padding(.vertical, 7)
            .foregroundStyle(foreground)
            .background(background, in: Capsule())
            .scaleEffect(pressed ? 0.96 : 1)
            .animation(.spring(response: 0.2, dampingFraction: 0.7), value: pressed)
            .contentShape(Capsule())
    }

    private var foreground: Color {
        switch kind {
        case .primary: return .black
        case .secondary: return .white
        case .quiet: return Color.white.opacity(0.6)
        }
    }

    private var background: Color {
        switch kind {
        case .primary(let c): return c
        case .secondary: return Color.white.opacity(0.14)
        case .quiet: return Color.clear
        }
    }
}

/// A borderless panel that takes clicks without taking focus from his app.
private final class AskWindow: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class AskPanel: NSObject {
    static let shared = AskPanel()
    static let size = CGSize(width: 380, height: 220)
    static let inset: CGFloat = 10

    private var panel: AskWindow?
    private var model: AskModel?
    private var poll: Task<Void, Never>?

    func start(base: String) {
        guard panel == nil else { return }
        let m = AskModel(base: base)
        model = m
        let p = AskWindow(contentRect: NSRect(origin: .zero, size: AskPanel.size),
                          styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
                          backing: .buffered, defer: false)
        p.level = .statusBar
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.hidesOnDeactivate = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        p.sharingType = .none
        let host = NSHostingView(rootView: AskCardView(m: m))
        host.frame = NSRect(origin: .zero, size: AskPanel.size)
        p.contentView = host
        panel = p
        poll = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let m = self.model else { return }
                await m.refresh()
                self.place(showing: m.current != nil || m.note != nil)
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    /// Top right of the screen he's using, under the menu bar. Off screen entirely when there's nothing to ask, so it
    /// can't catch a click meant for what's under it.
    private func place(showing: Bool) {
        guard let p = panel else { return }
        if !showing {
            if p.isVisible { p.orderOut(nil) }
            return
        }
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
        guard let vf = screen?.visibleFrame else { return }
        let origin = NSPoint(x: vf.maxX - AskPanel.size.width - 4, y: vf.maxY - AskPanel.size.height - 4)
        if p.frame.origin != origin { p.setFrameOrigin(origin) }
        if !p.isVisible || !p.isOnActiveSpace { p.orderFrontRegardless() }
    }
}
