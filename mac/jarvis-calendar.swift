// EventKit helper for Jarvis: prints one JSON object per line.
//   jarvis-calendar events <days>
//   jarvis-calendar reminders
//   jarvis-calendar add-reminder <title> [dueISO8601] [listName]
// Built by mac/install.sh with an embedded Info.plist so macOS can ask for Calendar/Reminders access.

import EventKit
import Foundation

let args = CommandLine.arguments
let mode = args.count > 1 ? args[1] : "events"
let store = EKEventStore()
let sem = DispatchSemaphore(value: 0)
var granted = false

let iso = ISO8601DateFormatter()
iso.formatOptions = [.withInternetDateTime]
iso.timeZone = TimeZone.current

func emit(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict),
       let s = String(data: data, encoding: .utf8) {
        print(s)
    }
}

func request(_ type: EKEntityType) {
    if #available(macOS 14.0, *) {
        if type == .event {
            store.requestFullAccessToEvents { g, _ in granted = g; sem.signal() }
        } else {
            store.requestFullAccessToReminders { g, _ in granted = g; sem.signal() }
        }
    } else {
        store.requestAccess(to: type) { g, _ in granted = g; sem.signal() }
    }
    _ = sem.wait(timeout: DispatchTime.now() + 60)
}

switch mode {
case "events":
    let days = args.count > 2 ? (Int(args[2]) ?? 1) : 1
    request(.event)
    guard granted else { emit(["error": "Calendar access not granted. Allow it in System Settings → Privacy & Security → Calendars."]); exit(2) }
    let start = Calendar.current.startOfDay(for: Date())
    let end = Calendar.current.date(byAdding: .day, value: max(days, 1), to: start) ?? start
    let pred = store.predicateForEvents(withStart: start, end: end, calendars: nil)
    for e in store.events(matching: pred).sorted(by: { $0.startDate < $1.startDate }) {
        emit([
            "title": e.title ?? "",
            "start": iso.string(from: e.startDate),
            "end": iso.string(from: e.endDate),
            "allDay": e.isAllDay,
            "calendar": e.calendar.title,
            "location": e.location ?? "",
        ])
    }

case "reminders":
    request(.reminder)
    guard granted else { emit(["error": "Reminders access not granted. Allow it in System Settings → Privacy & Security → Reminders."]); exit(2) }
    let pred = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil)
    store.fetchReminders(matching: pred) { rems in
        for r in rems ?? [] {
            var due = ""
            if let dc = r.dueDateComponents, let d = Calendar.current.date(from: dc) { due = iso.string(from: d) }
            emit(["title": r.title ?? "", "due": due, "list": r.calendar.title, "priority": r.priority])
        }
        sem.signal()
    }
    _ = sem.wait(timeout: DispatchTime.now() + 60)

case "add-reminder":
    request(.reminder)
    guard granted else { emit(["error": "Reminders access not granted."]); exit(2) }
    let r = EKReminder(eventStore: store)
    r.title = args.count > 2 ? args[2] : "Reminder"
    if args.count > 3, !args[3].isEmpty, let d = iso.date(from: args[3]) {
        r.dueDateComponents = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: d)
        r.addAlarm(EKAlarm(absoluteDate: d))
    }
    var cal = store.defaultCalendarForNewReminders()
    if args.count > 4, !args[4].isEmpty {
        cal = store.calendars(for: .reminder).first(where: { $0.title == args[4] }) ?? cal
    }
    r.calendar = cal
    do {
        try store.save(r, commit: true)
        emit(["ok": true, "title": r.title ?? "", "list": cal?.title ?? ""])
    } catch {
        emit(["error": "Could not save reminder: \(error.localizedDescription)"])
        exit(1)
    }

default:
    emit(["error": "unknown mode \(mode)"])
    exit(1)
}
