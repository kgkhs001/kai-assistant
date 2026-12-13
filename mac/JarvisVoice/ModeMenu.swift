// The menu bar's Mode submenu: which mode Kai is in (checked), and a tap on another switches it (the engine's
// modes.ts: Build, SEO, Trading, Ops, or Everything). Saying "<name> mode" or tapping a mode in the notch does the same.

import AppKit

@MainActor
final class ModeMenu: NSObject, NSMenuDelegate {
    /// The engine reads the playbooks from the repo's modes/ folder; these are the ones that ship.
    static let modes: [(key: String, title: String)] = [("auto", "Everything"), ("build", "Build"), ("seo", "SEO"), ("trading", "Trading"), ("ops", "Ops")]
    let menu = NSMenu(title: "Mode")
    /// Told after a switch, with the mode's title, so the notch can say it.
    var onSwitched: ((String) -> Void)?

    override init() {
        super.init()
        menu.delegate = self
        for m in ModeMenu.modes {
            let item = NSMenuItem(title: m.title, action: #selector(pick(_:)), keyEquivalent: "")
            item.representedObject = m.key
            item.target = self
            menu.addItem(item)
        }
    }

    func menuWillOpen(_ menu: NSMenu) { refresh() }

    /// Ask the engine which mode it's in and check that one.
    func refresh() {
        guard let url = URL(string: serverBase + "/api/mode") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2
        Task { @MainActor in
            guard let (d, _) = try? await URLSession.shared.data(for: req),
                  let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                  let cur = o["mode"] as? String else { return }
            self.check(cur)
        }
    }

    private func check(_ key: String) {
        for item in menu.items { item.state = (item.representedObject as? String) == key ? .on : .off }
    }

    @objc func pick(_ sender: NSMenuItem) {
        guard let key = sender.representedObject as? String, let url = URL(string: serverBase + "/api/mode") else { return }
        let title = sender.title
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 5
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["mode": key])
        check(key)
        Task { @MainActor in
            _ = try? await URLSession.shared.data(for: req)
            self.onSwitched?(title)
        }
    }
}
