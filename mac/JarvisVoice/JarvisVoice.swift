// The voice — a peacock feather that pops up when you call it, listens, talks to the engine, and speaks back.
//
//   • Say "Kairo, …" (wake word; the name comes from the engine) or press ⌥Space and speak. The feather
//     rises from the bottom of the screen; when it's done it sinks away again. Nothing on screen otherwise.
//   • The feather's eye shows the state: turquoise listening, a gold shimmer up the feather while it works,
//     blue as it speaks, lotus pink when it needs your okay. A soft flute note says it heard you.
//   • It works quietly and answers in a sentence, addressing you as "sir". The rare action that needs
//     your okay is read out: answer "yes", "no", or "always".
//   • Interrupt it any time: while it works or talks, say "Kairo, …" with something new, or just "stop" /
//     "wait" while it's talking. ⌥Space or a tap on the feather does the same. On the Mac's speakers,
//     Apple's echo cancellation lets the microphone hear you over its voice.
//   • Long jobs run in the background ("Kairo, in the background, research…"): it says "on it" and you
//     keep working. When one is done, or needs your okay, the feather comes up and tells you (or asks)
//     as soon as you aren't in the middle of something.
//   • Menu bar feather: talk, listening mode, echo cancellation, keep the feather on screen, flute chimes,
//     announce background tasks, new topic, restart the engine, permissions.
//   • Hands.swift: the app also gives the engine eyes and hands (screen, mouse, keyboard, app controls).
//   • The rest of the hearing: SpeechSessions.swift (speech to text), VoiceActivity.swift (voice or room?),
//     VoiceLogic.swift (the decisions: wake word, end of turn, names), VoiceEvents.swift (telemetry, event names
//     documented there), AudioRoutes.swift (audio devices and Bluetooth, for the Hands server).
//
// Built by mac/install.sh into ~/Applications/<Name>.app. Talks only to the local engine.

import AVFoundation
import Carbon
import Cocoa
import Combine
import CoreAudio
import CoreText
import Speech
import SwiftUI

// MARK: - Settings

let defaults = UserDefaults.standard
let port = ProcessInfo.processInfo.environment["JARVIS_PORT"] ?? defaults.string(forKey: "port") ?? "4141"
let serverBase = "http://127.0.0.1:\(port)"

enum ListenMode: String { case wake, push }
enum Answer { case yes, no, always }
enum JState { case offline, idle, listening, thinking, speaking, confirming }

/// Said while it's talking: "stop talking" (and stop the work, if it's still working).
let stopPhrases = ["stop", "cancel", "never mind", "nevermind", "quiet", "be quiet", "shut up", "enough", "that's enough", "halt", "pause", "silence"]
/// Said while it's talking: "hold on, I have something to say" (it stops and listens, no name needed).
let holdPhrases = ["wait", "hold on", "hang on", "one second", "one sec"]
/// Replies to "<name>?" that mean "nothing, carry on".
let dismissals = ["thanks", "thank you", "okay", "ok", "got it", "nothing", "no", "all good"]

/// Where his interruption starts in the transcript: the nth mention of the name, or of a phrase like "wait".
struct Anchor {
    var phrase: String?
    var index: Int
}

// MARK: - Controller

@MainActor
final class Controller: NSObject, ObservableObject, SFSpeechRecognizerDelegate {
    @Published var state: JState = .idle {
        didSet { if state != oldValue { updatePresence() } }
    }
    @Published var caption: String = ""
    /// The feather is out: he called it, and it stays until a moment after it's done.
    @Published private(set) var summoned = false {
        didSet { visible = summoned || pinned }
    }
    /// Keep the feather on screen even when it isn't in use (menu bar option; off by default).
    @Published var pinned: Bool = defaults.bool(forKey: "pinned") {
        didSet { defaults.set(pinned, forKey: "pinned"); visible = summoned || pinned }
    }
    /// Whether the feather is on screen.
    @Published private(set) var visible: Bool = defaults.bool(forKey: "pinned")
    /// A soft flute note when it starts listening and when it goes to work (otherwise the Mac's Tink / Pop).
    @Published var flute: Bool = defaults.object(forKey: "flute") as? Bool ?? true {
        didSet { defaults.set(flute, forKey: "flute") }
    }
    /// Say when a background task finishes, and ask when one needs his okay (menu bar option; on by default).
    @Published var announceTasks: Bool = defaults.object(forKey: "announceTasks") as? Bool ?? true {
        didSet { defaults.set(announceTasks, forKey: "announceTasks") }
    }
    /// How loud he is and how loud Kai is. Not published on purpose: these change dozens of times a second, and as
    /// @Published values each change re-laid-out the whole pill (its text included). The bars read `levels` once per
    /// frame instead; the only thing the pill needs to hear about is whether there's anything to follow (`hearing`).
    let levels = LevelFeed()
    var level: Float {      // microphone
        get { levels.mic }
        set {
            levels.mic = newValue
            let on = newValue > 0
            if on != hearing { hearing = on }
        }
    }
    var outLevel: Float {   // what it's saying
        get { levels.out }
        set { levels.out = newValue }
    }
    /// The microphone is carrying his voice right now (so the bars should be moving while it listens).
    @Published private(set) var hearing = false
    @Published var name: String = defaults.string(forKey: "assistantName") ?? "Kairo"
    @Published var mode: ListenMode = ListenMode(rawValue: defaults.string(forKey: "mode") ?? "wake") ?? .wake {
        didSet { defaults.set(mode.rawValue, forKey: "mode"); restartIdleListening() }
    }
    /// Play its voice through Apple's voice processing on speakers, so it can hear him over itself.
    @Published var echoCancellation: Bool = defaults.object(forKey: "echoCancellation") as? Bool ?? true {
        didSet { defaults.set(echoCancellation, forKey: "echoCancellation"); duplexRetryAt = .distantPast }
    }
    private(set) var address: String = defaults.string(forKey: "address") ?? "sir"
    private var wakeRegex: NSRegularExpression?
    private var wakeConfig = WakeConfig(words: [], name: "")
    private var wakeGuard = WakeGuard()
    /// His names for things (projects, people, companies), so the recognizer hears "Kanha", not "Connor".
    private var vocabulary: [String] = defaults.stringArray(forKey: "vocabulary") ?? []
    /// Seconds of real silence that mean he's finished talking (JARVIS_VOICE_PAUSE in jarvis.env; 1.8 by default).
    var pause: TimeInterval = defaults.object(forKey: "voicePause") as? Double ?? 1.8

    private var engine = AVAudioEngine()   // the plain microphone (replaced whole after a route change)
    private var tapInstalled = false
    private let duplex = Duplex()
    private var duplexRetryAt = Date.distantPast // voice processing failed: plain mic until then, or until the route changes
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var session: VoiceRecognizerSession? // the speech recognizer currently taking the microphone's audio
    private var sessionStartedAt = Date.distantPast
    private var analyzerFailures: [Date] = []
    private var analyzerOffUntil = Date.distantPast
    private var recognizerFailStreak = 0
    private let synth = AVSpeechSynthesizer()
    private let speechDelegate = SpeechDelegate()
    private var sessionId: String? = defaults.string(forKey: "sessionId")
    private var silenceTimer: Timer?
    private var restartTimer: Timer?
    private var followUpTimer: Timer?
    private var meterTimer: Timer?
    private var capturing = false {      // taking down a command (after the name, ⌥Space, or a follow-up)
        didSet { if capturing != oldValue { updatePresence() } }
    }
    private var pushToTalk = false
    private var bargeIn = false          // listening for him while it works or talks
    private var interrupting = false {   // he cut in while it worked or talked and is saying something new
        didSet { if interrupting != oldValue { updatePresence() } }
    }
    private var anchor = Anchor(phrase: nil, index: 0) // where his interruption starts in the transcript
    private var wakeCommandStart = 0     // the word in the transcript where this command starts
    private var wakeAcceptedAt = Date.distantPast
    private var wokeByName = false       // this capture started with the name (not ⌥Space or a follow-up)
    private var phraseBase = 0           // words in the transcript before the phrase he's on (since his last pause)
    private var lastText = ""
    private var lastWordCount = 0
    private var lastGrowthAt = Date.distantPast // when the transcript last gained a word
    private var lastChangeAt = Date.distantPast // when the transcript last changed at all
    private var isolationChecked = true  // this phrase has had its "he paused after it" look
    private var wakeNote: (reason: String, candidate: String, transcript: String, words: Int)?
    private var commandText = ""
    private var confirmHandler: ((String) -> Void)?
    private var permissionsOK = false
    private var askTask: Task<Void, Never>?
    private var inTurn = false {         // a request is in flight (working, asking, or speaking the answer)
        didSet { if inTurn != oldValue { updatePresence() } }
    }
    private var cancelled = false
    private var superseded = false       // the current request is being replaced by a newer one
    private var nextCommand: String?
    private var heldReply: String?       // an answer that arrived while he was talking, not yet spoken
    private var asking = false {         // asking him to okay an action ("Shall I…?")
        didSet { if asking != oldValue { updatePresence() } }
    }
    private var cutIn = false            // he cut it off with ⌥Space / a tap and is saying something
    private var lastWarm = Date.distantPast
    private var spokenLog = ""           // what it has said during this barge-in session (to tell echo from him)
    private var nowSpeaking = ""
    // Hearing when he's actually making sound, not just when the recognizer last wrote something down.
    private var lastVoiceAt = Date.distantPast
    private var lastHeardAt = Date.distantPast
    private var voicedSeconds = 0.0, heardSeconds = 0.0, statsAt = Date()
    private var stall = StallGuard()     // is the recognizer deaf, or is the room just not saying words?
    private var noiseFloorDB: Float = -60
    // Talking over it with no echo cancellation.
    private var echoGate = EchoGate()
    private var lastDoubleTalkAt = Date.distantPast
    private var duckUntil = Date.distantPast
    private var duckWork: DispatchWorkItem?
    // Staying alive: route changes, sleep, recognizer errors.
    private var watchdog: Timer?
    private var recoveryStreak = 0
    private var recoveryNotBefore = Date.distantPast
    private var recoveryWork: DispatchWorkItem?
    private var routeWork: DispatchWorkItem?
    private var lastRoute = AudioRoutes.Snapshot()
    private var sleeping = false
    private var engineFailures = 0
    private var observers: [NSObjectProtocol] = []
    private var aliasFileDate: Date?
    private var extraAliases: [String: [String]] = [:]
    // The transcript across recognizer sessions: it sometimes starts over after a pause; nothing he said is dropped.
    private var committedText = ""
    private var lastRaw = ""
    // "I wasn't finished": he kept talking after it had decided he was done.
    private var lastCommand = ""
    private var submittedAt = Date.distantPast
    private var firstSpokeAt: Date?
    private var continuing = false {
        didSet { if continuing != oldValue { updatePresence() } }
    }
    private var continuationMerge = false
    private var freshFrom = 0      // where his new words start in the barge-in transcript (counted in words)
    private var quietWords = 0     // transcript length (in words) the last time none of it was his
    private var generation = 0 // identifies the current recognition session; stale callbacks are ignored
    private lazy var http: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 900
        cfg.timeoutIntervalForResource = 900
        return URLSession(configuration: cfg)
    }()

    override init() {
        super.init()
        synth.delegate = speechDelegate
        speechDelegate.onFinish = { [weak self] in Task { @MainActor in self?.speakFinished() } }
        duplex.mic.onReading = { [weak self] r in Task { @MainActor in self?.hear(r) } }
        let saved = defaults.stringArray(forKey: "wakeWords") ?? []
        setWakeWords(saved.isEmpty ? Controller.defaultWakeWords(name) : saved)
    }

    var sir: String { address.isEmpty ? "" : ", \(address)" }
    /// "Sir" (capitalised, for the start of a sentence).
    var Address: String { address.isEmpty ? "" : address.prefix(1).uppercased() + String(address.dropFirst()) }
    /// He is in the middle of saying something (a command, an interruption): don't talk over it or stop listening.
    private var userTalking: Bool { capturing || interrupting || continuing }

    /// Apple's recognizer came back (or went away). Only matters while it's the backend in use.
    nonisolated func speechRecognizer(_ speechRecognizer: SFSpeechRecognizer, availabilityDidChange available: Bool) {
        Task { @MainActor in
            // Apple's old recognizer reports this whether or not it's in use.
            if self.session == nil || self.session?.backend == "sfspeech" {
                VoiceEvents.log(available ? "recognizer_restart" : "recognizer_unavailable", ["reason": "recognizer_available", "backend": "sfspeech"])
            }
            if available, self.session == nil { self.scheduleRecovery("recognizer_available") }
        }
    }

    /// One microphone buffer's worth of hearing: is it his voice or the room? Also where the things that depend on
    /// silence get their chance: phrase boundaries, a lone soundalike of the name, talking over it.
    private func hear(_ r: VoiceActivityDetector.Reading) {
        let now = Date()
        let dt = min(0.5, now.timeIntervalSince(lastHeardAt))
        lastHeardAt = now
        // Only when it means something. While it waits for its name the pill sits in .listening, and following room noise
        // there redrew the pill all day (8-10% CPU on this Mac) for no one.
        let quiet = state == .idle || state == .offline || (state == .listening && !(r.speech || capturing || interrupting || continuing))
        let shown: Float = quiet ? 0 : min(r.rms * 8, 1)
        if level != shown { level = shown }
        noiseFloorDB = r.floorDB
        if r.speech { lastVoiceAt = now }
        heardSeconds += dt
        if r.speech {
            voicedSeconds += dt
            stall.noteVoice(dt, at: now.timeIntervalSinceReferenceDate)
        }
        if now.timeIntervalSince(statsAt) >= 300 {
            VoiceEvents.log("vad_stats", ["floor_db": r.floorDB, "speech_ratio": heardSeconds > 0 ? voicedSeconds / heardSeconds : 0, "device": AudioRoutes.snapshot().input])
            statsAt = now
            voicedSeconds = 0
            heardSeconds = 0
        }
        watchPhrase(now)
        if !duplex.isRunning, !nowSpeaking.isEmpty, player?.isPlaying == true {
            let outDB = Float(outLevel) * 45 - 45
            if echoGate.update(micDB: r.levelDB, outDB: outDB, speech: r.speech, dt: dt) {
                lastDoubleTalkAt = now
                duckPlayback(now)
            }
        }
    }

    /// While waiting for the name: he paused, so the phrase is over.
    private func watchPhrase(_ now: Date) {
        guard !capturing, !interrupting, !continuing, mode == .wake, state == .listening || (bargeIn && state == .thinking) else { return }
        let quiet = now.timeIntervalSince(lastVoiceAt)
        if quiet >= 0.6, !isolationChecked {
            isolationChecked = true
            if !bargeIn, lastWordCount > phraseBase, evaluateWake(lastText, isolated: true) { return }
        }
        if quiet >= 1.0, lastWordCount > phraseBase {
            flushWakeNote()
            phraseBase = lastWordCount
        }
    }

    /// He made a sound in the last `seconds` (speech, a long "uhh", a breath before the next part).
    private func voiceWithin(_ seconds: TimeInterval) -> Bool { Date().timeIntervalSince(lastVoiceAt) < seconds }

    /// Right after it decided he was done: more words from him now mean he wasn't.
    private var inContinuationWindow: Bool {
        guard inTurn, !lastCommand.isEmpty else { return false }
        if let spoke = firstSpokeAt { return Date().timeIntervalSince(spoke) < 2.5 }
        return Date().timeIntervalSince(submittedAt) < 12
    }

    // MARK: the feather comes when called

    private var dismissTimer: Timer?
    private var flashUntil = Date.distantPast
    /// How long the feather stays after it's done (time to read the last words, or to say one more thing).
    static let linger: TimeInterval = 2.5

    /// He's talking to it, or it's working, asking or answering. (Listening for its name doesn't count.)
    var engaged: Bool {
        capturing || interrupting || continuing || inTurn || asking || state == .thinking || state == .speaking || state == .confirming
    }

    /// Bring the feather up while it's engaged; let it sink a moment after.
    private func updatePresence() {
        if engaged {
            dismissTimer?.invalidate()
            dismissTimer = nil
            if !summoned { summoned = true }
            return
        }
        guard summoned else { return }
        dismissTimer?.invalidate()
        dismissTimer = Timer.scheduledTimer(withTimeInterval: max(Controller.linger, flashUntil.timeIntervalSinceNow), repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, !self.engaged else { return }
                self.dismissTimer = nil
                self.summoned = false
            }
        }
    }

    /// Show the feather for a few seconds with a message he should see (offline, a permission to allow…).
    func flash(_ seconds: TimeInterval) {
        flashUntil = max(flashUntil, Date().addingTimeInterval(seconds))
        if !summoned { summoned = true }
        updatePresence()
    }

    /// The sound for "I'm listening" and "on it": a flute note, or the Mac's own sounds if he turned it off.
    private func chime(_ kind: Flute.Kind) {
        if flute, Flute.play(kind) { return }
        switch kind {
        case .call:
            NSSound(named: "Tink")?.play()
        case .work:
            if let pop = NSSound(named: "Pop") {
                pop.volume = 0.35
                pop.play()
            }
        }
    }

    // MARK: identity (name, wake words, how to address him) — set by the engine

    static func defaultWakeWords(_ name: String) -> [String] {
        let n = name.lowercased()
        switch n {
        case "kairo": return ["kairo", "cairo", "kyro", "kiro", "kai ro", "ky ro"]
        case "kai": return ["kai", "kye", "ky", "kairo", "cairo", "kyro", "kiro", "kai ro"]
        default: return [n]
        }
    }

    private func setWakeWords(_ words: [String]) {
        wakeConfig = WakeConfig(words: words, name: name)
        let alts = words.map { NSRegularExpression.escapedPattern(for: $0).replacingOccurrences(of: " ", with: "\\s+") }
        guard !alts.isEmpty else { return }
        wakeRegex = try? NSRegularExpression(pattern: "\\b(?:(?:hey|okay|ok)\\s+)?(?:" + alts.joined(separator: "|") + ")\\b",
                                             options: [.caseInsensitive])
    }

    private func applyIdentity(name newName: String, address newAddress: String, wake: [String]) {
        if !newName.isEmpty, newName != name {
            name = newName
            defaults.set(newName, forKey: "assistantName")
            if state == .listening, !capturing { caption = "Say “\(name), …”" }
        }
        address = newAddress
        defaults.set(newAddress, forKey: "address")
        let words = wake.isEmpty ? Controller.defaultWakeWords(name) : wake
        defaults.set(words, forKey: "wakeWords")
        setWakeWords(words)
    }

    /// Every mention of the name in a transcript.
    private func wakeMatches(in text: String) -> [Range<String.Index>] {
        guard let re = wakeRegex else { return [] }
        let ns = NSRange(text.startIndex..<text.endIndex, in: text)
        return re.matches(in: text, range: ns).compactMap { Range($0.range, in: text) }
    }

    // MARK: permissions + startup

    func start() {
        caption = "Starting…"
        SFSpeechRecognizer.requestAuthorization { [weak self] status in
            AVCaptureDevice.requestAccess(for: .audio) { micOK in
                Task { @MainActor in
                    guard let self else { return }
                    self.permissionsOK = micOK && (status == .authorized || self.analyzerAllowed)
                    if !self.permissionsOK {
                        self.caption = "Allow Microphone and Speech Recognition for \(self.name) in System Settings → Privacy & Security."
                        self.state = .offline
                        self.flash(12)
                        return
                    }
                    self.lastRoute = AudioRoutes.snapshot()
                    self.installObservers()
                    self.restartIdleListening()
                    self.pollServer()
                    self.pollNotices()
                }
            }
        }
    }

    private func pollServer() {
        Task { [weak self] in
            var misses = 0
            while true {
                guard let self else { return }
                let up = await self.refreshStatus()
                misses = up ? 0 : misses + 1
                // One slow answer on a busy Mac isn't an outage: going offline means not listening for the name.
                if misses >= 2, self.state == .idle || self.state == .listening, !self.inTurn, !self.userTalking {
                    self.state = .offline
                    self.caption = "Engine offline. In Terminal: jarvis restart"
                    self.stopRecognition()
                } else if up, self.state == .offline {
                    self.state = .idle
                    self.restartIdleListening()
                }
                try? await Task.sleep(nanoseconds: self.state == .offline ? 5_000_000_000 : 15_000_000_000)
            }
        }
    }

    // MARK: background tasks: say when one is done, ask when one needs his okay (only when he isn't busy)

    struct Notice {
        let id: String
        let kind: String
        let text: String
        let preface: String?
        let ask: String?
        let approvalId: String?
    }
    private var announcing = false
    /// Questions he didn't answer: when they were asked and how often (asked again after 10 minutes, at most twice).
    private var asked: [String: (at: Date, times: Int)] = [:]

    private func pollNotices() {
        Task { [weak self] in
            while true {
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                guard let self else { return }
                guard !self.announcing, !self.engaged, self.permissionsOK, self.state != .offline else { continue }
                guard let n = await self.nextNotice(), !self.announcing, !self.engaged else { continue }
                await self.announce(n)
            }
        }
    }

    /// The oldest thing still to say (a question he didn't answer waits 10 minutes before it's asked again).
    private func nextNotice() async -> Notice? {
        guard let url = URL(string: serverBase + "/api/notices") else { return nil }
        var req = URLRequest(url: url)
        req.timeoutInterval = 3
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              let r = resp as? HTTPURLResponse, r.statusCode == 200,
              let list = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return nil }
        for o in list {
            guard let id = o["id"] as? String, let kind = o["kind"] as? String, let text = o["text"] as? String else { continue }
            if let a = asked[id], Date().timeIntervalSince(a.at) < 600 { continue }
            return Notice(id: id, kind: kind, text: text, preface: o["preface"] as? String, ask: o["ask"] as? String,
                          approvalId: o["approvalId"] as? String)
        }
        return nil
    }

    private func ackNotice(_ id: String) async {
        asked[id] = nil
        guard let url = URL(string: serverBase + "/api/notices/ack") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 3
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["id": id])
        _ = try? await URLSession.shared.data(for: req)
    }

    /// Say it (a task is done) or ask it (a task needs his okay), then go back to listening for his name.
    private func announce(_ n: Notice) async {
        if !announceTasks {
            // Quiet: the notification he already got is enough; questions wait in the web app.
            if n.kind != "approval" { await ackNotice(n.id) }
            return
        }
        announcing = true
        defer { announcing = false }
        stopRecognition()
        if n.kind == "approval", let approvalId = n.approvalId {
            let times = (asked[n.id]?.times ?? 0) + 1
            asked[n.id] = (Date(), times)
            let answer = await confirm(n.ask ?? n.text, preface: n.preface)
            if let answer {
                await approve(id: approvalId, answer: answer)
                await ackNotice(n.id)
                caption = answer == .no ? "Understood\(sir)." : "Okay\(sir)."
            } else if times >= 2 {
                await ackNotice(n.id) // asked twice: it waits in the web app (and the task skips it after an hour)
            }
            if state == .confirming { state = .idle }
        } else {
            caption = n.text
            await speak(n.text)
            await ackNotice(n.id)
        }
        if !engaged { restartIdleListening() }
    }

    /// Is the engine up? Also picks up the name, wake words and form of address.
    private func refreshStatus() async -> Bool {
        guard let url = URL(string: serverBase + "/api/status") else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 5
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              let r = resp as? HTTPURLResponse, r.statusCode == 200 else { return false }
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            applyIdentity(name: obj["name"] as? String ?? name,
                          address: obj["address"] as? String ?? address,
                          wake: obj["wakeWords"] as? [String] ?? [])
            if let p = (obj["voicePause"] as? NSNumber)?.doubleValue, p >= 0.5, p <= 5, p != pause {
                pause = p
                defaults.set(p, forKey: "voicePause")
            }
            if let words = obj["vocabulary"] as? [String], words != vocabulary {
                vocabulary = words
                defaults.set(words, forKey: "vocabulary")
            }
            loadExtraAliases()
        }
        return true
    }

    /// Forget the current conversation, here and in the engine (which would otherwise resume the voice thread).
    func newTopic() {
        sessionId = nil
        defaults.removeObject(forKey: "sessionId")
        guard let url = URL(string: serverBase + "/api/sessions/clear") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 5
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["channel": "voice"])
        URLSession.shared.dataTask(with: req).resume()
    }

    /// He started talking to us: have the engine start up (and load the voice) while he finishes the sentence.
    private func warmEngine() {
        guard Date().timeIntervalSince(lastWarm) > 20, let url = URL(string: serverBase + "/api/warm") else { return }
        lastWarm = Date()
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 3
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["channel": "voice", "resumeChannel": true, "voice": true]
        if let sessionId { body["sessionId"] = sessionId }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: req).resume()
    }

    // MARK: listening

    /// Idle behaviour: in wake-word mode we listen continuously for the name; in push-to-talk mode we wait.
    func restartIdleListening() {
        guard permissionsOK, state != .speaking, state != .thinking, state != .confirming else { return }
        stopRecognition(keepMic: mode == .wake)
        capturing = false
        pushToTalk = false
        bargeIn = false
        interrupting = false
        continuing = false
        if mode == .wake {
            startRecognition()
            state = .listening
            caption = "Say “\(name), …”"
        } else {
            state = .idle
            caption = "Press ⌥Space and speak"
        }
    }

    /// ⌥Space or a click on the bubble.
    func toggle() {
        switch state {
        case .speaking:
            // Cut in: stop talking and listen to him.
            stopSpeaking()
            beginPushToTalk()
            cutIn = true
        case .thinking:
            cancelCurrent()
        case .confirming:
            if capturing { finishCapture() }
        case .offline:
            flash(5)
            Task { if await refreshStatus() { state = .idle; restartIdleListening() } }
        case .idle:
            beginPushToTalk()
        case .listening:
            if continuing { finishContinuation() } else if interrupting { finishInterrupt() } else if capturing { finishCapture() } else { beginPushToTalk() }
        }
    }

    private func beginPushToTalk() {
        stopRecognition(keepMic: true)
        cutIn = false
        capturing = true
        wokeByName = false
        pushToTalk = true
        bargeIn = false
        interrupting = false
        continuing = false
        commandText = ""
        startRecognition()
        state = .listening
        caption = "Listening…"
        chime(.call)
        warmEngine()
        // Called up and then nothing said: give up after a while, so the feather doesn't hang around.
        followUpTimer?.invalidate()
        followUpTimer = Timer.scheduledTimer(withTimeInterval: 8, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.state == .listening, self.capturing, self.pushToTalk,
                      self.confirmHandler == nil, self.commandText.isEmpty else { return }
                self.finishCapture()
            }
        }
    }

    /// Echo cancellation is worth it only when its voice comes out of speakers the mic can hear, and when the input
    /// and output are a pair Apple's voice processing can run on.
    private var wantsDuplex: Bool {
        guard echoCancellation, Date() >= duplexRetryAt, Controller.outputRoute() == .speakers else { return false }
        if let why = AudioRoutes.duplexObstacle() {
            VoiceEvents.log("echo_cancel_state", ["state": "skipped", "reason": why, "input": lastRoute.input, "output": lastRoute.output])
            return false
        }
        return true
    }

    /// While it works and while it talks, keep listening for him ("<name>, …", "stop", "wait").
    private func startBargeIn() {
        guard permissionsOK, mode == .wake, state == .thinking || state == .speaking, !userTalking, !asking else { return }
        if bargeIn, session != nil { return } // already listening
        restartBargeIn()
    }

    /// (Re)start the barge-in recognizer, keeping the echo-cancelled audio running if it is.
    private func restartBargeIn() {
        let keepDuplex = duplex.isRunning
        let tryDuplex = !keepDuplex && wantsDuplex
        stopRecognition(keepDuplex: keepDuplex, keepMic: !keepDuplex && !tryDuplex)
        capturing = false
        pushToTalk = false
        bargeIn = true
        spokenLog = nowSpeaking
        quietWords = 0
        echoGate.reset()
        if keepDuplex || (tryDuplex && duplex.start()) {
            startRecognition(source: .duplex)
            if !keepDuplex { watchDuplex() }
        } else {
            // No echo cancellation: words still reach it, the echo gate decides what counts. Try again in a while.
            if tryDuplex { duplexRetryAt = Date().addingTimeInterval(300) }
            startRecognition(source: .main)
        }
    }

    /// If voice processing started but no microphone audio arrives, give up on it for a while.
    private func watchDuplex() {
        let run = duplex.runs
        let before = duplex.mic.buffers
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard let self, self.duplex.runs == run, self.duplex.isRunning, self.duplex.mic.buffers == before else { return }
            NSLog("Echo cancellation: no microphone audio; using the plain microphone instead.")
            VoiceEvents.log("echo_cancel_state", ["state": "failed", "reason": "no_mic_audio", "input": self.lastRoute.input, "output": self.lastRoute.output])
            self.duplexRetryAt = Date().addingTimeInterval(300)
            self.duplex.stop()
            if self.bargeIn, !self.interrupting { self.restartBargeIn() }
        }
    }

    private enum MicSource { case main, duplex }

    /// SpeechAnalyzer unless it's been failing (or he set defaults key speechBackend to "sf").
    private var analyzerAllowed: Bool {
        guard #available(macOS 26.0, *) else { return false }
        return defaults.string(forKey: "speechBackend") != "sf" && Date() >= analyzerOffUntil
    }

    private func makeSession(_ update: @escaping @Sendable (SpeechUpdate) -> Void) -> VoiceRecognizerSession? {
        let strings = Array(([name, "Hey \(name)", "\(name) stop", "stop", "wait"] + vocabulary).prefix(100))
        if #available(macOS 26.0, *), analyzerAllowed {
            let farField = AudioRoutes.micOverride() != nil || lastRoute.inputTransport == "builtin"
            if let s = AnalyzerSession(strings: strings, farField: farField, update: update) { return s }
        }
        guard let recognizer, recognizer.isAvailable else {
            VoiceEvents.log("recognizer_unavailable", ["backend": "sfspeech"])
            return nil
        }
        return SFRecognizerSession(recognizer: recognizer, strings: strings, update: update)
    }

    /// The plain microphone. Stays up across recognizer sessions, so swapping recognizers loses no audio.
    private func startMainMic() -> Bool {
        duplex.stop() // one microphone user at a time
        if engine.isRunning, tapInstalled { return true }
        // AVAudioEngine raises an exception Swift can't catch on a device with no input, or a format of 0 Hz
        // (seen for a moment while a Bluetooth headset changes profile). Check first, and try again later if so.
        guard AudioRoutes.hasInput() else {
            VoiceEvents.log("engine_error", ["stage": "no_input_device"])
            caption = "No microphone available."
            return false
        }
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        let input = engine.inputNode
        var device = lastRoute.input
        var policy = "system_default"
        if let unit = input.audioUnit, let mic = AudioRoutes.micOverride(), AudioRoutes.use(mic, on: unit) {
            device = mic.name
            policy = "builtin_over_bluetooth"
        }
        let format = input.inputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            VoiceEvents.log("engine_error", ["stage": "invalid_format", "message": "\(format)"])
            return false
        }
        let tap = duplex.mic
        input.installTap(onBus: 0, bufferSize: 2048, format: nil) { buffer, _ in tap.feed(buffer) }
        tapInstalled = true
        engine.prepare()
        do {
            try engine.start()
        } catch {
            let ns = error as NSError
            VoiceEvents.log("engine_error", ["stage": "start", "code": ns.code, "message": ns.localizedDescription])
            caption = "Microphone error: \(error.localizedDescription)"
            rebuildMainEngine() // a failed engine doesn't reliably start again
            return false
        }
        VoiceEvents.log("engine_start", ["source": "main", "device": device, "sample_rate": format.sampleRate, "channels": Int(format.channelCount), "policy": policy])
        return true
    }

    private func stopMainMic() {
        if engine.isRunning { engine.stop() }
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
    }

    private func rebuildMainEngine() {
        stopMainMic()
        engine = AVAudioEngine()
    }

    @discardableResult
    private func startRecognition(source: MicSource = .main, keepTranscript: Bool = false) -> Bool {
        if !keepTranscript {
            committedText = ""
            lastRaw = ""
            phraseBase = 0
            lastText = ""
            lastWordCount = 0
        }
        if source == .main, !startMainMic() {
            scheduleRecovery("mic_start_failed")
            return false
        }
        generation += 1
        let gen = generation
        let update: @Sendable (SpeechUpdate) -> Void = { [weak self] u in
            Task { @MainActor in
                guard let self, self.generation == gen else { return }
                self.handle(u)
            }
        }
        guard let s = makeSession(update) else {
            caption = "Speech recognition is not available right now."
            scheduleRecovery("recognizer_available")
            return false
        }
        session = s
        VoiceEvents.log("recognizer_session", ["backend": s.backend])
        sessionStartedAt = Date()
        lastChangeAt = Date()
        duplex.mic.sink = { buffer in s.append(buffer) }
        armSessionLimit(gen)
        return true
    }

    /// SFSpeechRecognizer ends a session after about a minute, so it's renewed before that, in a pause if there is one.
    /// A SpeechAnalyzer session has no such limit; a long renewal just keeps its transcript from growing forever.
    private func armSessionLimit(_ gen: Int, after seconds: TimeInterval? = nil) {
        let limit = seconds ?? (session?.backend == "analyzer" ? 600 : 50)
        restartTimer?.invalidate()
        restartTimer = Timer.scheduledTimer(withTimeInterval: limit, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == gen else { return }
                if self.session?.backend != "analyzer", self.voiceWithin(0.4), Date().timeIntervalSince(self.sessionStartedAt) < 56 {
                    self.armSessionLimit(gen, after: 0.5)
                    return
                }
                if self.session?.backend == "analyzer", self.voiceWithin(0.8) {
                    self.armSessionLimit(gen, after: 5)
                    return
                }
                VoiceEvents.log("recognizer_restart", ["reason": "session_limit", "backend": self.session?.backend ?? ""])
                if self.interrupting || self.continuing || self.capturing {
                    self.continueListening()
                } else if self.bargeIn {
                    self.restartBargeIn()
                } else if self.state == .listening {
                    self.restartIdleListening()
                }
            }
        }
    }

    private func stopRecognition(keepDuplex: Bool = false, keepTimer: Bool = false, keepMic: Bool = false) {
        generation += 1
        if !keepTimer {
            silenceTimer?.invalidate()
            endpointDone = nil
        }
        restartTimer?.invalidate()
        duplex.mic.sink = nil
        session?.cancel()
        session = nil
        if !keepMic { stopMainMic() }
        if !keepDuplex { duplex.stop() }
        if !keepMic { level = 0 }
    }

    private func handle(_ u: SpeechUpdate) {
        if let error = u.error {
            handleSpeechError(error)
            return
        }
        let raw = u.text
        // The recognizer sometimes starts its transcript over after a pause: keep what came before.
        if Controller.startedOver(from: lastRaw, to: raw) { committedText = Controller.joined(committedText, lastRaw) }
        lastRaw = raw
        let text = Controller.joined(committedText, raw)
        noteTranscript(text, finalized: u.finalized)

        if bargeIn {
            handleBargeIn(text, isFinal: u.ended)
            return
        }

        if !capturing {
            if evaluateWake(text, isolated: false) {
                // handled below: he's being taken down now, or (a command before the name) already was
            } else if u.ended, state == .listening {
                VoiceEvents.log("recognizer_restart", ["reason": "session_end", "backend": session?.backend ?? ""])
                flushWakeNote()
                restartIdleListening() // the session ended without the name: keep listening
                return
            }
        } else if pushToTalk {
            commandText = text.trimmingCharacters(in: .whitespacesAndNewlines)
            caption = commandText.isEmpty ? "Listening…" : commandText
        } else {
            updateCommand(text)
        }

        if capturing {
            if u.ended, confirmHandler == nil {
                // The recognizer closed its session after a pause. That isn't him being done: keep listening,
                // and let the silence decide.
                continueListening()
                armEndpoint(final: false) { [weak self] in self?.finishCapture() }
            } else {
                armEndpoint(final: u.ended) { [weak self] in self?.finishCapture() }
            }
        }
    }

    /// Note what the transcript is doing, for the endpoint decision and the stalled-recognizer check.
    private func noteTranscript(_ text: String, finalized: String?) {
        let now = Date()
        if text != lastText {
            lastChangeAt = now
            stall.noteChange()
            isolationChecked = false
        }
        lastText = text
        let count = VoiceText.tokens(text).count
        if count > lastWordCount {
            lastGrowthAt = now
            recognizerFailStreak = 0
            stall.noteWords()
        }
        lastWordCount = count
        if !capturing, !interrupting, !continuing {
            if phraseBase > count { phraseBase = count }
            // A finished segment is a phrase boundary even if the room's too noisy for the voice detector to find one.
            if let f = finalized, !f.isEmpty {
                let done = VoiceText.tokens(Controller.joined(committedText, f)).count
                if done > phraseBase {
                    flushWakeNote()
                    phraseBase = done
                }
            }
        }
    }

    // MARK: the wake word

    /// Is this phrase him calling it? True if a capture started (or finished, for a command before the name).
    private func evaluateWake(_ text: String, isolated: Bool) -> Bool {
        let tokens = VoiceText.tokens(text)
        if phraseBase > tokens.count { phraseBase = tokens.count }
        let phrase = tokens[phraseBase...].map(\.norm)
        guard !phrase.isEmpty else { return false }
        let now = Date().timeIntervalSinceReferenceDate
        let decision = WakeMatcher.evaluate(words: phrase, config: wakeConfig, isolated: isolated,
                                            strict: wakeGuard.isStrict(at: now), recentVoice: voiceWithin(3))
        switch decision {
        case .accept(let m):
            acceptWake(m, tokens: tokens, text: text)
            return true
        case .pending:
            wakeNote = nil
        case .reject(let reason, let candidate):
            wakeNote = (reason, candidate, VoiceText.text(from: phraseBase, tokens: tokens, in: text), phrase.count)
        case .none:
            // Room talk: what it heard matters only for how a phrase starts, so only that much goes in the log.
            wakeNote = ("no_candidate", "", phrase.prefix(4).joined(separator: " "), phrase.count)
        }
        return false
    }

    private func flushWakeNote() {
        guard let n = wakeNote else { return }
        wakeNote = nil
        VoiceEvents.log("wake_rejected", ["reason": n.reason, "candidate": n.candidate, "transcript": String(n.transcript.prefix(160)), "words": n.words, "backend": session?.backend ?? ""])
    }

    private func acceptWake(_ m: WakeMatch, tokens: [VoiceToken], text: String) {
        wakeNote = nil
        capturing = true
        wokeByName = true
        wakeAcceptedAt = Date()
        wakeCommandStart = phraseBase + m.commandStart
        let command: String
        if let end = m.commandEnd {
            command = VoiceText.text(from: wakeCommandStart, to: phraseBase + end, tokens: tokens, in: text)
        } else {
            command = VoiceText.text(from: wakeCommandStart, tokens: tokens, in: text)
        }
        commandText = command
        caption = commandText.isEmpty ? "Yes\(sir)?" : commandText
        VoiceEvents.log("wake_accepted", ["tier": m.tier, "matched": m.matched, "transcript": String(VoiceText.text(from: phraseBase, tokens: tokens, in: text).prefix(160)),
                                          "command": String(command.prefix(160)), "backend": session?.backend ?? ""])
        chime(.call)
        warmEngine()
        lastGrowthAt = Date()
        if m.commandEnd != nil {
            finishCapture() // "what's the weather, Kai": he has already said it all
        } else {
            armEndpoint(final: false) { [weak self] in self?.finishCapture() } // he may say nothing at all
        }
    }

    /// While taking down a command that began with the name: everything after the name.
    private func updateCommand(_ text: String) {
        let tokens = VoiceText.tokens(text)
        if phraseBase > tokens.count { phraseBase = tokens.count }
        // A revision can move or respell the name ("Hi" becomes "Hey Kai"): follow it if it's still recognizably there.
        if case .accept(let m) = WakeMatcher.evaluate(words: tokens[phraseBase...].map(\.norm), config: wakeConfig, isolated: false, strict: false, recentVoice: true),
           m.commandEnd == nil {
            wakeCommandStart = phraseBase + m.commandStart
        }
        commandText = VoiceText.text(from: min(wakeCommandStart, tokens.count), tokens: tokens, in: text)
        caption = commandText.isEmpty ? "Listening…" : commandText
    }

    // MARK: staying alive

    /// The recognizer stopped: it gave up on a pause, hit a limit, or something's wrong. Keep what he said and carry on.
    private func handleSpeechError(_ ns: NSError) {
        // No speech detected / cancelled / session ended: normal life for a recognizer.
        let benign = (ns.domain == "kAFAssistantErrorDomain" && [203, 216, 301, 1110].contains(ns.code)) || ns.domain == NSCocoaErrorDomain && ns.code == NSUserCancelledError
        let backend = session?.backend ?? ""
        VoiceEvents.log("recognizer_error", ["backend": backend, "domain": ns.domain, "code": ns.code, "message": ns.localizedDescription, "benign": benign, "state": "\(state)"])
        if !benign { recognizerFailStreak += 1 }
        if backend == "analyzer", !benign {
            let now = Date()
            analyzerFailures = analyzerFailures.filter { now.timeIntervalSince($0) < 300 } + [now]
            if analyzerFailures.count >= 2 {
                analyzerOffUntil = now.addingTimeInterval(1800)
                analyzerFailures = []
                VoiceEvents.log("backend_fallback", ["from": "analyzer", "to": "sfspeech", "reason": "\(ns.domain) \(ns.code)"])
            }
        }
        let delay = benign ? 0.2 : min(15.0, 0.3 * pow(2.0, Double(recognizerFailStreak)))
        let gen = generation
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard let self, self.generation == gen else { return }
            VoiceEvents.log("recognizer_restart", ["reason": "error", "backend": backend])
            if self.continuing {
                self.continueListening()
                if !(self.silenceTimer?.isValid ?? false) { self.armEndpoint(final: false) { [weak self] in self?.finishContinuation() } }
            } else if self.interrupting {
                self.continueListening()
                if !(self.silenceTimer?.isValid ?? false) { self.armEndpoint(final: false, holding: self.anchor.phrase != nil) { [weak self] in self?.finishInterrupt() } }
            } else if self.bargeIn {
                self.restartBargeIn()
            } else if self.capturing, self.state == .listening || self.state == .confirming {
                // Mid-command, or after ⌥Space: he may not be done. The silence and the timers decide, not the error.
                self.continueListening()
                if !(self.silenceTimer?.isValid ?? false) { self.armEndpoint(final: false) { [weak self] in self?.finishCapture() } }
            } else if self.state == .listening {
                self.restartIdleListening()
            }
        }
    }

    private func installObservers() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
            let from = note.object as? AVAudioEngine
            Task { @MainActor in
                guard let self, let from, from === self.engine || from === self.duplex.currentEngine else { return }
                self.routeChanged("engine_config")
            }
        })
        AudioRoutes.listen { [weak self] what in Task { @MainActor in self?.routeChanged(what) } }
        let workspace = NSWorkspace.shared.notificationCenter
        observers.append(workspace.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.goingToSleep("system_sleep") }
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.wokeUp("system_wake") }
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.goingToSleep("session_inactive") }
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.wokeUp("session_active") }
        })
        recognizer?.delegate = self
        watchdog?.invalidate()
        watchdog = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.watchdogTick() }
        }
    }

    private func goingToSleep(_ what: String) {
        VoiceEvents.log(what)
        sleeping = true
        stopRecognition()
    }

    private func wokeUp(_ what: String) {
        VoiceEvents.log(what)
        // The audio hardware and the speech service take a moment to come back.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.sleeping = false
                self.recoveryStreak = 0
                self.recoveryNotBefore = .distantPast
                self.lastHeardAt = Date()
                self.recoverAudio("system_wake")
            }
        }
    }

    /// The default devices, the device list, or an engine's format changed. These come in bursts while a device
    /// connects, so act once it has settled.
    private func routeChanged(_ trigger: String) {
        routeWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor in self?.applyRouteChange(trigger) }
        }
        routeWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: work)
    }

    private func applyRouteChange(_ trigger: String) {
        let now = AudioRoutes.snapshot()
        let changed = now != lastRoute
        // The engine that should be running stopped itself, which is how AVAudioEngine reports a format change.
        let stopped = (tapInstalled && !engine.isRunning) || (session != nil && !tapInstalled && !duplex.isRunning)
        guard changed || stopped else { return }
        VoiceEvents.log("audio_route_change", ["trigger": trigger, "input": now.input, "output": now.output, "input_transport": now.inputTransport,
                                               "output_transport": now.outputTransport, "input_rate": now.inputRate, "changed": changed])
        lastRoute = now
        duplexRetryAt = .distantPast // a new pair of devices: echo cancellation may work now
        echoGate.reset()
        recoveryStreak = 0
        recoveryNotBefore = .distantPast
        recoverAudio("route_change")
    }

    private func scheduleRecovery(_ reason: String) {
        guard recoveryWork == nil else { return }
        let wait = max(0.5, recoveryNotBefore.timeIntervalSinceNow)
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor in
                self?.recoveryWork = nil
                self?.recoverAudio(reason)
            }
        }
        recoveryWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + wait, execute: work)
    }

    /// Bring the microphone and recognizer back, whatever was going on, without losing what he has said.
    private func recoverAudio(_ reason: String) {
        guard permissionsOK, !sleeping, state != .offline else { return }
        let now = Date()
        guard now >= recoveryNotBefore else {
            scheduleRecovery(reason)
            return
        }
        recoveryStreak += 1
        let backoff = min(30.0, 0.5 * pow(2.0, Double(recoveryStreak - 1)))
        recoveryNotBefore = now.addingTimeInterval(backoff)
        VoiceEvents.log("recognizer_restart", ["reason": reason, "backend": session?.backend ?? "", "streak": recoveryStreak])
        recoveryWork?.cancel()
        recoveryWork = nil
        stopRecognition(keepTimer: true)
        rebuildMainEngine()
        if continuing || interrupting || capturing {
            let done: () -> Void = continuing ? { [weak self] in self?.finishContinuation() }
                : interrupting ? { [weak self] in self?.finishInterrupt() } : { [weak self] in self?.finishCapture() }
            committedText = Controller.joined(committedText, lastRaw)
            lastRaw = ""
            if bargeIn, wantsDuplex, duplex.start() {
                startRecognition(source: .duplex, keepTranscript: true)
            } else {
                startRecognition(source: .main, keepTranscript: true)
            }
            if !(silenceTimer?.isValid ?? false) { armEndpoint(final: false, holding: interrupting && anchor.phrase != nil, done) }
        } else if bargeIn {
            restartBargeIn()
        } else if state == .listening || (state == .idle && mode == .wake) {
            restartIdleListening()
        }
    }

    /// Every few seconds: if it should be hearing him, is it? Heals whatever nothing else caught.
    private func watchdogTick() {
        guard permissionsOK, !sleeping, state != .offline else { return }
        let now = Date()
        let shouldHear = bargeIn || capturing || (state == .listening && mode == .wake && !announcing)
        if shouldHear {
            var problem: String?
            if session == nil {
                problem = "watchdog_no_session"
            } else if now.timeIntervalSince(sessionStartedAt) > 3, now.timeIntervalSince(duplex.mic.lastBufferAt) > 3 {
                problem = "watchdog_no_audio"
            } else if stall.shouldRestart(at: now.timeIntervalSinceReferenceDate, recentVoice: voiceWithin(1.5)) {
                // Eight seconds of talking and the recognizer hasn't written a word: give it a new session (the mic is fine).
                // If the last new session didn't bring a word back either, it's the sound, not the recognizer: benign.
                // So is a stretch the recognizer's own detector didn't take for speech: it heard the room and rightly wrote
                // nothing. The new session still happens (a stuck analyzer stops reporting too), it just isn't a fault.
                let heard = session?.heardSpeech(within: StallGuard.needVoice + 2)
                var fields: [String: Any] = ["reason": "watchdog_stalled", "action": "new_session", "backoff_s": stall.cooldown,
                                             "streak": stall.streak, "benign": stall.streak > 1 || heard == false]
                if let heard { fields["recognizer_heard_speech"] = heard }
                VoiceEvents.log("watchdog", fields)
                VoiceEvents.log("recognizer_restart", ["reason": "watchdog_stalled", "backend": session?.backend ?? ""])
                if continuing || interrupting || capturing { continueListening() } else if bargeIn { restartBargeIn() } else { restartIdleListening() }
                return
            }
            if let problem {
                VoiceEvents.log("watchdog", ["reason": problem, "action": "recover", "backoff_s": max(0, recoveryNotBefore.timeIntervalSince(now))])
                scheduleRecovery(problem)
                return
            }
            // Healthy for a while: forget past trouble.
            if recoveryStreak > 0, now.timeIntervalSince(recoveryNotBefore) > 60 { recoveryStreak = 0 }
        } else if mode == .wake, state == .idle, !engaged, !announcing, !asking, now.timeIntervalSince(lastStateNudge) > 5 {
            // Nothing's going on but it isn't listening for its name.
            lastStateNudge = now
            VoiceEvents.log("watchdog", ["reason": "watchdog_idle", "action": "restart"])
            restartIdleListening()
        }
    }

    private var lastStateNudge = Date.distantPast

    private func loadExtraAliases() {
        let path = VoiceEvents.path.replacingOccurrences(of: "logs/voice-events.jsonl", with: "voice-aliases.json")
        let date = (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date
        guard date != aliasFileDate else { return }
        aliasFileDate = date
        guard let data = FileManager.default.contents(atPath: path),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: [String]] else {
            extraAliases = [:]
            return
        }
        extraAliases = obj
    }

    /// "truck day" -> "TruckDay": his names, spelled his way, before the engine sees them.
    private func correctedVocabulary(_ text: String) -> String {
        var aliases = VocabularyCorrector.seedAliases
        for (k, v) in extraAliases { aliases[k, default: []] += v }
        let checker = NSSpellChecker.shared
        let fixed = VocabularyCorrector.correct(text, vocabulary: vocabulary, aliases: aliases) { word in
            checker.checkSpelling(of: word, startingAt: 0).location == NSNotFound
        }
        for c in fixed.changes { VoiceEvents.log("vocab_corrected", ["from": c.from, "to": c.to]) }
        return fixed.text
    }

    /// Start a new recognizer session without losing what he has said so far (or the endpoint timer).
    private func continueListening() {
        committedText = Controller.joined(committedText, lastRaw)
        lastRaw = ""
        let duplexOn = duplex.isRunning
        stopRecognition(keepDuplex: duplexOn, keepTimer: true, keepMic: !duplexOn)
        startRecognition(source: duplexOn ? .duplex : .main, keepTranscript: true)
    }

    private var endpointDone: (() -> Void)?
    private var endpointHolding = false

    /// End his turn after real silence. Called whenever the transcript changes; the checking happens in endpointTick.
    private func armEndpoint(final: Bool, holding: Bool = false, _ done: @escaping () -> Void) {
        if final {
            silenceTimer?.invalidate()
            endpointDone = nil
            logEndpoint("recognizer_final", need: 0)
            done()
            return
        }
        if endpointDone == nil { lastGrowthAt = max(lastGrowthAt, Date().addingTimeInterval(-0.2)) }
        endpointDone = done
        endpointHolding = holding
        if !(silenceTimer?.isValid ?? false) {
            silenceTimer = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.endpointTick() }
            }
        }
    }

    private func endpointTick() {
        guard let done = endpointDone else {
            silenceTimer?.invalidate()
            return
        }
        let now = Date()
        let need = EndpointPolicy.requiredSilence(commandText, holding: endpointHolding, pause: pause, confirming: confirmHandler != nil)
        guard case .finish(let reason) = EndpointPolicy.decide(need: need, sinceVoice: now.timeIntervalSince(lastVoiceAt), sinceGrowth: now.timeIntervalSince(lastGrowthAt)) else { return }
        silenceTimer?.invalidate()
        endpointDone = nil
        logEndpoint(reason, need: need)
        done()
    }

    private func logEndpoint(_ reason: String, need: TimeInterval) {
        let now = Date()
        let mode = confirmHandler != nil ? "confirm" : interrupting ? "interrupt" : continuing ? "continue" : pushToTalk ? "push" : "wake"
        VoiceEvents.log("endpoint", ["reason": reason, "need_s": need, "since_voice_s": now.timeIntervalSince(lastVoiceAt), "since_growth_s": now.timeIntervalSince(lastGrowthAt),
                                     "words": VoiceText.words(commandText).count, "mode": mode])
    }

    static func after(_ r: Range<String.Index>, in text: String) -> String {
        String(text[r.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
    }

    private func finishCapture() {
        guard capturing else { return }
        silenceTimer?.invalidate()
        followUpTimer?.invalidate()
        let cmd = commandText.trimmingCharacters(in: .whitespacesAndNewlines)
        stopRecognition()
        capturing = false
        pushToTalk = false
        let wasCutIn = cutIn
        cutIn = false
        if wokeByName {
            wokeByName = false
            let now = Date()
            if cmd.isEmpty {
                wakeGuard.noteAbandoned(at: now.timeIntervalSinceReferenceDate)
                VoiceEvents.log("wake_abandoned", ["matched_after_s": now.timeIntervalSince(wakeAcceptedAt)])
            } else {
                wakeGuard.noteCommand()
            }
        }

        if let handler = confirmHandler {
            confirmHandler = nil
            handler(cmd)
            return
        }
        let lower = Controller.normalized(cmd)
        if stopPhrases.contains(lower), inTurn, streaming {
            cancelCurrent() // ⌥Space while it worked, then "stop": stop the work too
            return
        }
        if cmd.isEmpty || stopPhrases.contains(lower) || lower == "nothing" || (wasCutIn && dismissals.contains(lower)) {
            resumeAfterInterruption()
            return
        }
        if lower.hasPrefix("new topic") || lower.hasPrefix("start over") || lower.hasPrefix("new conversation") {
            newTopic()
            Task { await speak("New topic\(sir)."); restartIdleListening() }
            return
        }
        lastCommand = cmd
        submit(cmd)
    }

    // MARK: being interrupted

    /// What he said while it was working or talking.
    private func handleBargeIn(_ text: String, isFinal: Bool) {
        if continuing {
            commandText = Controller.wordsAfter(freshFrom, in: text)
            caption = commandText.isEmpty ? "Go on…" : commandText
            if isFinal { continueListening() }
            armEndpoint(final: false) { [weak self] in self?.finishContinuation() }
            return
        }
        if interrupting {
            commandText = interruptionText(in: text)
            caption = commandText.isEmpty ? (anchor.phrase == nil ? "Yes\(sir)?" : "Listening…") : commandText
            if isFinal { continueListening() }
            armEndpoint(final: false, holding: anchor.phrase != nil) { [weak self] in self?.finishInterrupt() }
            return
        }
        let heard = Controller.normalized(text)
        let said = Controller.normalized(spokenLog)
        let talking = state == .speaking || speechLoop != nil
        let now = Date()
        let ducked = now < duckUntil
        // Can this be trusted to be him and not its own voice coming back through the mic?
        let echoSafe = !talking || duplex.isRunning || Controller.outputRoute() != .speakers || ducked
        let overIt = echoSafe || now.timeIntervalSince(lastDoubleTalkAt) < 2
        let names = wakeMatches(in: text)
        var called: Anchor?
        if talking {
            // Its voice is in the mic, so phrase boundaries mean nothing: his name, more times than it said its own name.
            if names.count > wakeMatches(in: spokenLog).count { called = Anchor(phrase: nil, index: names.count - 1) }
        } else {
            // It's working quietly: the same rules as when it's idle.
            let tokens = VoiceText.tokens(text)
            if phraseBase > tokens.count { phraseBase = tokens.count }
            let phrase = tokens[phraseBase...].map(\.norm)
            if case .accept(let m) = WakeMatcher.evaluate(words: phrase, config: wakeConfig, isolated: false,
                                                          strict: wakeGuard.isStrict(at: now.timeIntervalSinceReferenceDate), recentVoice: voiceWithin(3)),
               m.commandEnd == nil {
                if m.tier == "alias" || m.tier == "lone_alias" {
                    called = Anchor(phrase: m.matched, index: max(0, Controller.matches(of: m.matched, in: text).count - 1))
                } else {
                    called = Anchor(phrase: nil, index: max(0, names.count - 1))
                }
            }
        }
        let logBargeIn: (String) -> Void = { [weak self] kind in
            guard let self else { return }
            VoiceEvents.log("barge_in", ["kind": kind, "transcript": String(text.suffix(160)), "echo_safe": echoSafe, "duplex": self.duplex.isRunning, "state": "\(self.state)"])
        }
        if let called {
            logBargeIn("name")
            beginInterruption(called, text: text)
        } else if state == .speaking, let p = Controller.newPhrase(holdPhrases, heard: heard, said: said) {
            // "wait" / "hold on" while it talks: stop and listen, no name needed.
            if overIt {
                logBargeIn("hold")
                beginInterruption(Anchor(phrase: p, index: Controller.matches(of: p, in: text).count - 1), text: text)
            } else {
                noteEchoRejected(p, text: text)
            }
        } else if state == .speaking, let p = Controller.newPhrase(stopPhrases, heard: heard, said: said) {
            // "stop" while it talks: quiet now; if it's still working on something, stop that too.
            if overIt {
                logBargeIn("stop")
                if inTurn, streaming { cancelCurrent() } else { stopSpeaking() }
            } else {
                noteEchoRejected(p, text: text)
            }
        } else {
            // He's talking, no name needed. Right after it decided he was done, that means he wasn't: take down
            // the rest and do the whole thing. While it's answering, it means he's cutting in: stop and listen.
            let fresh = Controller.freshWordCount(heard: text, said: spokenLog)
            if fresh == 0 { quietWords = Controller.spaceWords(text).count }
            let window = inContinuationWindow
            if echoSafe, fresh >= (talking ? 4 : 2), voiceWithin(1.5), window || talking {
                logBargeIn("continuation")
                beginContinuation(text, merge: window)
            } else if isFinal {
                restartBargeIn()
            }
        }
    }

    /// A stop word turned up while its own voice is the likelier explanation. Logged once per session of listening.
    private func noteEchoRejected(_ phrase: String, text: String) {
        guard phrase != lastEchoRejected else { return }
        lastEchoRejected = phrase
        VoiceEvents.log("barge_in_rejected", ["reason": "echo_unsafe", "transcript": String(text.suffix(120)), "phrase": phrase])
    }

    private var lastEchoRejected = ""

    /// He kept talking. Stop (talking, and the request if it was only half of what he meant) and take down the rest.
    private func beginContinuation(_ text: String, merge: Bool) {
        continuing = true
        continuationMerge = merge
        freshFrom = min(quietWords, Controller.spaceWords(text).count)
        if state == .speaking || speechLoop != nil { stopSpeaking() }
        if merge, inTurn {
            // What it was working on was only half the request: drop it; the whole thing goes in when he's done.
            superseded = true
            cancelled = true
            askTask?.cancel()
        }
        state = .listening
        commandText = Controller.wordsAfter(freshFrom, in: text)
        caption = commandText.isEmpty ? "Go on…" : commandText
        armEndpoint(final: false) { [weak self] in self?.finishContinuation() }
    }

    private func finishContinuation() {
        guard continuing else { return }
        continuing = false
        silenceTimer?.invalidate()
        let more = commandText.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = Controller.normalized(more)
        stopRecognition()
        bargeIn = false
        if continuationMerge {
            let whole = Controller.joined(lastCommand, more)
            lastCommand = whole
            submit("[He wasn't finished; this replaces his last message] " + whole)
        } else if stopPhrases.contains(lower) {
            if inTurn, streaming { cancelCurrent() } else { resumeAfterInterruption() }
        } else if more.isEmpty || dismissals.contains(lower) {
            resumeAfterInterruption(sayHeldReply: more.isEmpty)
        } else {
            lastCommand = more
            submit("[Cut in while you were talking] " + more)
        }
    }

    private func beginInterruption(_ a: Anchor, text: String) {
        interrupting = true
        anchor = a
        if state == .speaking || speechLoop != nil { stopSpeaking() }
        commandText = ""
        commandText = interruptionText(in: text)
        state = .listening
        caption = commandText.isEmpty ? (a.phrase == nil ? "Yes\(sir)?" : "Listening…") : commandText
        chime(.call)
        warmEngine()
        armEndpoint(final: false, holding: a.phrase != nil) { [weak self] in self?.finishInterrupt() }
    }

    /// The part of the transcript after the name (or "wait") that started the interruption.
    private func interruptionText(in text: String) -> String {
        let ms = anchor.phrase.map { Controller.matches(of: $0, in: text) } ?? wakeMatches(in: text)
        guard !ms.isEmpty else { return commandText }
        return Controller.after(ms[max(0, min(anchor.index, ms.count - 1))], in: text)
    }

    private func finishInterrupt() {
        guard interrupting else { return }
        interrupting = false
        silenceTimer?.invalidate()
        let cmd = commandText.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = Controller.normalized(cmd)
        if stopPhrases.contains(lower) {
            if inTurn, streaming { cancelCurrent() } else { resumeAfterInterruption() }
        } else if cmd.isEmpty || dismissals.contains(lower) {
            // A false alarm (or "thanks"): say the answer if it came in meanwhile and nothing was said yet.
            resumeAfterInterruption(sayHeldReply: cmd.isEmpty)
        } else {
            stopRecognition()
            lastCommand = cmd
            submit(cmd)
        }
    }

    /// Nothing new after all: carry on with the work if there is some, otherwise go back to listening.
    private func resumeAfterInterruption(sayHeldReply: Bool = false) {
        interrupting = false
        capturing = false
        let held = heldReply ?? ""
        heldReply = nil
        if !inTurn, sayHeldReply, !held.isEmpty {
            bargeIn = false
            stopRecognition()
            Task { [weak self] in
                await self?.speak(held)
                self?.restartIdleListening()
            }
        } else if inTurn, streaming {
            state = .thinking
            caption = "Working…"
            bargeIn = false
            startBargeIn()
        } else if inTurn {
            stopRecognition() // the answer was being spoken; the turn wraps up and listens again
        } else {
            stopRecognition()
            state = .idle
            restartIdleListening()
        }
    }

    /// Run a request, replacing the one in flight if there is one.
    private func submit(_ raw: String) {
        let cmd = correctedVocabulary(raw)
        heldReply = nil
        if inTurn, askTask != nil {
            nextCommand = cmd
            superseded = true
            cancelled = true
            stopSpeaking()
            askTask?.cancel()
            state = .thinking
            caption = "On it…"
        } else {
            askTask = Task { [weak self] in await self?.ask(cmd) }
        }
    }

    private func startNext() {
        superseded = false
        if let next = nextCommand {
            nextCommand = nil
            askTask = Task { [weak self] in await self?.ask(next) }
        } else if userTalking {
            return // he's still talking; what he says next is the request
        } else {
            state = .idle
            restartIdleListening()
        }
    }

    /// Cancel the current task (⌥Space, or "<name>, stop" while it works).
    private func cancelCurrent() {
        guard inTurn || state == .confirming else { return }
        cancelled = true
        bargeIn = false
        interrupting = false
        continuing = false
        stopRecognition()
        if let handler = confirmHandler {
            confirmHandler = nil
            handler("no")
        }
        stopSpeaking()
        askTask?.cancel()
        state = .thinking
        caption = "Stopping…"
    }

    // MARK: talking to the engine

    private func ask(_ prompt: String) async {
        inTurn = true
        submittedAt = Date()
        firstSpokeAt = nil
        quietWords = 0
        heldReply = nil
        state = .thinking
        caption = "On it…"
        cancelled = false
        superseded = false
        chime(.work)
        bargeIn = false
        startBargeIn()
        muted = false
        neuralFailures = 0
        streaming = true
        defer { streaming = false }
        var streamed = ""
        var pending = "" // streamed text not yet handed to the voice
        var finalText = ""
        var errorText: String?
        do {
            guard let url = URL(string: serverBase + "/api/chat") else { inTurn = false; return }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            var body: [String: Any] = ["prompt": prompt, "channel": "voice", "resumeChannel": true, "voice": true]
            if let sessionId { body["sessionId"] = sessionId }
            req.httpBody = try JSONSerialization.data(withJSONObject: body)

            let (bytes, resp) = try await http.bytes(for: req)
            guard let r = resp as? HTTPURLResponse, r.statusCode == 200 else { throw URLError(.badServerResponse) }
            var event = "message"
            for try await line in bytes.lines {
                if line.hasPrefix("event:") {
                    event = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                } else if line.hasPrefix("data:") {
                    let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                    guard let d = payload.data(using: .utf8),
                          let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { continue }
                    switch event {
                    case "text":
                        let delta = obj["delta"] as? String ?? ""
                        streamed += delta
                        pending += delta
                        // Start talking as soon as a sentence is complete; later sentences are made while this one plays.
                        // (Not while he's talking: those sentences wait.)
                        if !userTalking {
                            caption = Controller.tail(streamed, 140)
                            for sentence in Controller.takeSentences(&pending) where !muted { enqueueSpeech(sentence) }
                        }
                    case "session":
                        if let id = obj["sessionId"] as? String { sessionId = id; defaults.set(id, forKey: "sessionId") }
                    case "tool":
                        if !userTalking { caption = obj["summary"] as? String ?? caption }
                    case "approval":
                        if !muted, !userTalking { enqueueSpeech(pending) }
                        pending = ""
                        await drainSpeech()
                        let id = obj["id"] as? String ?? ""
                        let summary = obj["summary"] as? String ?? "do that"
                        var answer = Answer.no
                        if !cancelled, !userTalking { answer = await confirm(summary) ?? .no }
                        await approve(id: id, answer: answer)
                        if cancelled || userTalking { break }
                        state = .thinking
                        caption = answer == .no ? "Understood\(sir)." : "Working…"
                        startBargeIn()
                    case "done":
                        finalText = obj["text"] as? String ?? ""
                        if let id = obj["sessionId"] as? String, !id.isEmpty { sessionId = id; defaults.set(id, forKey: "sessionId") }
                        if let e = obj["error"] as? String, !e.isEmpty { errorText = e }
                    default:
                        break
                    }
                    event = "message"
                }
            }
        } catch {
            stopSpeaking()
            streaming = false
            inTurn = false
            if superseded || nextCommand != nil {
                // He asked for something else: drop this one quietly and do that.
                startNext()
                return
            }
            if userTalking { return } // he's mid-sentence; that capture decides what happens next
            bargeIn = false
            stopRecognition()
            if cancelled || Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled {
                muted = false
                caption = "Stopped."
                await speak("Stopped\(sir).")
                state = .idle
                restartIdleListening()
                return
            }
            await speak(address.isEmpty ? "The engine is offline." : "\(Address), the engine is offline.")
            state = .offline
            caption = "Engine offline. In Terminal: jarvis restart"
            flash(8)
            return
        }
        streaming = false
        if streamed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let reply = finalText.isEmpty ? (errorText ?? "") : finalText
            if !reply.isEmpty, !userTalking {
                caption = Controller.tail(reply, 200)
                if !muted { enqueueSpeech(reply) }
            }
        } else if !userTalking {
            if !muted { enqueueSpeech(pending) }
            caption = Controller.tail(finalText.isEmpty ? streamed : finalText, 200)
        }
        if userTalking, !muted {
            // He cut in before it could answer. Keep the answer in case that was a false alarm.
            let reply = streamed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? (finalText.isEmpty ? (errorText ?? "") : finalText) : pending
            heldReply = reply.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        // Keep listening while it speaks the answer, so he can cut in.
        if speechLoop != nil, !userTalking, !bargeIn { startBargeIn() }
        await drainSpeech()
        inTurn = false
        if superseded || nextCommand != nil {
            startNext()
            return
        }
        if userTalking { return } // he interrupted the answer; that capture decides what's next
        bargeIn = false
        stopRecognition()
        if state == .speaking || state == .thinking { state = .idle }
        // If it ended on a question ("Shall I go ahead?"), listen for the answer right away:
        // no need to say the name again.
        let reply = (finalText.isEmpty ? streamed : finalText).trimmingCharacters(in: .whitespacesAndNewlines)
        if !muted, reply.hasSuffix("?") {
            listenForFollowUp()
        } else {
            restartIdleListening()
        }
    }

    private func listenForFollowUp() {
        guard permissionsOK else { return }
        stopRecognition()
        capturing = true
        wokeByName = false
        pushToTalk = true
        bargeIn = false
        commandText = ""
        startRecognition()
        state = .listening
        caption = "Listening…"
        followUpTimer?.invalidate()
        followUpTimer = Timer.scheduledTimer(withTimeInterval: 7, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.state == .listening, self.capturing, self.pushToTalk,
                      self.confirmHandler == nil, self.commandText.isEmpty else { return }
                self.restartIdleListening()
            }
        }
    }

    private func approve(id: String, answer: Answer) async {
        guard let url = URL(string: serverBase + "/api/approve") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["id": id, "approve": answer != .no, "always": answer == .always])
        _ = try? await URLSession.shared.data(for: req)
    }

    /// Ask out loud and listen for yes / no / always. Silence counts as no.
    /// nil: he didn't answer.
    private func confirm(_ summary: String, preface: String? = nil) async -> Answer? {
        asking = true
        defer { asking = false }
        bargeIn = false
        stopRecognition()
        state = .confirming
        let lead = preface.map { Controller.forSpeech($0, limit: 200) + " " } ?? ""
        await speak("\(lead)Shall I \(Controller.forSpeech(summary, limit: 200))\(sir)?")
        state = .confirming
        caption = "Shall I \(Controller.tail(summary, 90))?  Yes · No · Always"
        return await withCheckedContinuation { (cont: CheckedContinuation<Answer?, Never>) in
            var finished = false
            confirmHandler = { heard in
                guard !finished else { return }
                finished = true
                let said = heard.trimmingCharacters(in: .whitespacesAndNewlines)
                cont.resume(returning: said.isEmpty ? nil : Controller.parseAnswer(said))
            }
            stopRecognition()
            capturing = true
            wokeByName = false
            pushToTalk = true
            commandText = ""
            startRecognition()
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 20_000_000_000)
                guard let self, let handler = self.confirmHandler, !finished else { return }
                self.confirmHandler = nil
                self.capturing = false
                self.stopRecognition()
                handler("")
            }
        }
    }

    // MARK: speaking
    //
    // Replies are spoken sentence by sentence as they arrive. While one sentence plays, the next one's
    // audio is already being made by the engine's neural voice (Kokoro, on this Mac). If that voice isn't
    // available, the built-in macOS voice is used instead. During a request the voice goes through the
    // echo-cancelled audio unit when it can (so "stop" is heard over it), otherwise through a normal player.

    private var speechQueue: [String] = []
    private var speechLoop: Task<Void, Never>?
    private var prefetched: (text: String, task: Task<Data?, Never>)?
    private var player: AVAudioPlayer?
    private let playerDelegate = PlayerDelegate()
    private var playContinuation: CheckedContinuation<Void, Never>?
    private var speakContinuation: CheckedContinuation<Void, Never>?
    private var playToken = 0
    private var loopToken = 0
    private var streaming = false
    private var muted = false
    private var neuralFailures = 0

    /// Speak text and wait until it has been said.
    private func speak(_ text: String) async {
        enqueueSpeech(text)
        await drainSpeech()
        if state == .speaking { state = .idle }
    }

    /// Queue text to be spoken and return immediately.
    private func enqueueSpeech(_ text: String) {
        let t = Controller.forSpeech(text).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, t.rangeOfCharacter(from: .alphanumerics) != nil else { return }
        speechQueue.append(t)
        if speechLoop == nil { runSpeechLoop() } else { prefetchNext() }
    }

    private func prefetchNext() {
        guard prefetched == nil, let next = speechQueue.first else { return }
        prefetched = (next, Task { [weak self] in await self?.fetchAudio(next) ?? nil })
    }

    private func runSpeechLoop() {
        if !bargeIn { stopRecognition() } // not listening for interruptions: don't transcribe its own voice
        state = .speaking
        loopToken += 1
        let token = loopToken
        speechLoop = Task { [weak self] in
            var first = true
            while let self, !Task.isCancelled, self.loopToken == token, !self.speechQueue.isEmpty {
                let sentence = self.speechQueue.removeFirst()
                let audioTask: Task<Data?, Never>
                if let p = self.prefetched, p.text == sentence {
                    audioTask = p.task
                    self.prefetched = nil
                } else {
                    audioTask = Task { [weak self] in await self?.fetchAudio(sentence) ?? nil }
                }
                self.prefetchNext()
                let audio = await audioTask.value
                if Task.isCancelled || self.loopToken != token { break }
                if first {
                    // Don't start talking over him: if he's still making sound, give him a moment to finish.
                    first = false
                    var waited = 0.0
                    while self.voiceWithin(0.5), waited < 2.5, !Task.isCancelled, self.loopToken == token {
                        try? await Task.sleep(nanoseconds: 150_000_000)
                        waited += 0.15
                    }
                    if Task.isCancelled || self.loopToken != token { break }
                    if self.inTurn, self.firstSpokeAt == nil { self.firstSpokeAt = Date() }
                    // A clean transcript from here on, so words from before it spoke don't count as him cutting in.
                    if self.bargeIn, !self.userTalking { self.restartBargeIn() }
                }
                if !self.userTalking { self.state = .speaking }
                self.nowSpeaking = sentence
                self.spokenLog += " " + sentence
                if let audio {
                    await self.play(audio)
                } else {
                    await self.speakSystem(sentence)
                }
                self.nowSpeaking = ""
            }
            guard let self, self.loopToken == token else { return }
            self.speechLoop = nil
            if self.state == .speaking {
                self.state = self.asking ? .confirming : self.streaming ? .thinking : .idle
                if self.streaming { self.startBargeIn() }
            }
        }
    }

    private func drainSpeech() async {
        while let loop = speechLoop { await loop.value }
    }

    /// Stop talking now (a tap, ⌥Space, "stop", or him cutting in).
    private func stopSpeaking() {
        muted = true
        speechQueue.removeAll()
        prefetched?.task.cancel()
        prefetched = nil
        speechLoop?.cancel()
        speechLoop = nil
        loopToken += 1
        player?.stop()
        duplex.stopPlayback()
        playFinished()
        synth.stopSpeaking(at: .immediate)
        speakFinished()
        nowSpeaking = ""
        if state == .speaking { state = streaming ? .thinking : .idle }
    }

    private func fetchAudio(_ text: String) async -> Data? {
        guard neuralFailures < 3, let url = URL(string: serverBase + "/api/speak") else { return nil }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 60
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["text": text])
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            guard let r = resp as? HTTPURLResponse else { neuralFailures += 1; return nil }
            if r.statusCode == 503 { neuralFailures = 3; return nil } // neural voice not installed
            guard r.statusCode == 200, data.count > 44 else { neuralFailures += 1; return nil }
            neuralFailures = 0
            return data
        } catch {
            neuralFailures += 1
            return nil
        }
    }

    /// Play one sentence: through the echo-cancelled unit while it's running, otherwise a normal player.
    private func play(_ data: Data) async {
        if duplex.isRunning, let pcm = Duplex.pcmBuffer(wav: data) {
            startMeter(Duplex.envelope(pcm))
            let played = await duplex.play(pcm)
            stopMeter()
            if played { return }
        }
        await playWithPlayer(data)
    }

    /// Drive the reactor from a precomputed loudness envelope (one value per 50 ms).
    private func startMeter(_ levels: [Float]) {
        meterTimer?.invalidate()
        let start = Date()
        meterTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                let i = Int(Date().timeIntervalSince(start) / 0.05)
                self.outLevel = i < levels.count ? levels[i] : 0
            }
        }
    }

    private func stopMeter() {
        meterTimer?.invalidate()
        meterTimer = nil
        outLevel = 0
    }

    private func playWithPlayer(_ data: Data) async {
        guard let p = try? AVAudioPlayer(data: data) else { return }
        player = p
        p.delegate = playerDelegate
        p.isMeteringEnabled = true
        p.volume = Date() < duckUntil ? 0.18 : 1
        p.prepareToPlay()
        playToken += 1
        let token = playToken
        let limit = UInt64((p.duration + 2.0) * 1_000_000_000.0)
        playerDelegate.onFinish = { [weak self] in Task { @MainActor in self?.playFinished() } }
        // Feed the reactor with how loud the voice is right now.
        meterTimer?.invalidate()
        meterTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, let pl = self.player, pl.isPlaying else { return }
                pl.updateMeters()
                let db = pl.averagePower(forChannel: 0) // -160 … 0
                self.outLevel = max(0, min(1, (db + 45) / 45))
            }
        }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            self.playContinuation = cont
            if !p.play() { self.playFinished() }
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: limit)
                guard let self, self.playToken == token else { return }
                self.playFinished()
            }
        }
    }

    /// He seems to be talking over it and there's no echo cancellation: turn its voice right down for a moment, so the
    /// recognizer can hear what he's saying. If it was nothing, the voice comes back up by itself.
    private func duckPlayback(_ now: Date) {
        let was = now < duckUntil
        duckUntil = now.addingTimeInterval(1.6)
        duckWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor in self?.player?.setVolume(1, fadeDuration: 0.2) }
        }
        duckWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
        guard !was else { return }
        player?.setVolume(0.18, fadeDuration: 0.08)
        VoiceEvents.log("barge_in", ["kind": "duck", "transcript": "", "echo_safe": false, "duplex": false, "state": "\(state)"])
    }

    private func playFinished() {
        meterTimer?.invalidate()
        meterTimer = nil
        outLevel = 0
        let c = playContinuation
        playContinuation = nil
        c?.resume()
    }

    /// The built-in macOS voice, used only if the neural voice isn't available.
    private func speakSystem(_ text: String) async {
        let spoken = String(text.prefix(1200))
        let utterance = AVSpeechUtterance(string: spoken)
        utterance.voice = Controller.preferredVoice()
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        playToken += 1
        let token = playToken
        let seconds: Double = min(90.0, 4.0 + Double(spoken.count) * 0.08)
        let budget: UInt64 = UInt64(seconds * 1_000_000_000.0)
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            self.speakContinuation = cont
            self.synth.speak(utterance)
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: budget)
                guard let self, self.playToken == token, self.speakContinuation != nil else { return }
                self.synth.stopSpeaking(at: .immediate)
                self.speakFinished()
            }
        }
    }

    private func speakFinished() {
        let c = speakContinuation
        speakContinuation = nil
        c?.resume()
    }

    // MARK: helpers

    static func preferredVoice() -> AVSpeechSynthesisVoice? {
        let voices = AVSpeechSynthesisVoice.speechVoices().filter { $0.language == "en-GB" || $0.language == "en-US" }
        let rank: (AVSpeechSynthesisVoice) -> Int = { v in
            var s = 0
            if v.quality == .premium { s += 20 } else if v.quality == .enhanced { s += 10 }
            if v.language == "en-GB" { s += 4 }
            if ["Daniel", "Arthur", "Oliver", "Evan", "Tom"].contains(v.name) { s += 3 }
            return s
        }
        return voices.max(by: { rank($0) < rank($1) }) ?? AVSpeechSynthesisVoice(language: "en-GB")
    }

    /// "yes" / "yeah go ahead" → yes; "always" / "from now on" / "don't ask again" → always; anything else → no.
    static func parseAnswer(_ s: String) -> Answer {
        let plain = s.lowercased().replacingOccurrences(of: "’", with: "'")
        let t = " " + plain.replacingOccurrences(of: #"[^a-z' ]+"#, with: " ", options: .regularExpression) + " "
        let always = [" always ", "from now on", "don't ask", "dont ask", "do not ask", "every time", "stop asking", "never ask"]
        if always.contains(where: { t.contains($0) }) { return .always }
        let no = [" no ", " nope ", " nah ", " don't ", " dont ", " do not ", " cancel ", " stop ", " deny ", " never ", " negative ", " wait "]
        if no.contains(where: { t.contains($0) }) { return .no }
        let yes = [" yes ", " yeah ", " yep ", " yup ", " sure ", " go ahead ", " do it ", " approve ", " okay ", " ok ", " confirm ",
                   " please ", " fine ", " go for it ", " affirmative ", " send it ", " yes please ", " proceed "]
        return yes.contains(where: { t.contains($0) }) ? .yes : .no
    }

    /// Lowercase words only ("That’s enough!" → "that's enough"), for comparing what was heard with what was said.
    static func normalized(_ s: String) -> String {
        s.lowercased()
            .replacingOccurrences(of: "’", with: "'")
            .replacingOccurrences(of: #"[^a-z0-9' ]+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }

    static func newPhrase(_ phrases: [String], heard: String, said: String) -> String? {
        EchoText.newPhrase(phrases, heard: heard, said: said)
    }

    /// Lowercase words, apostrophes kept ("what's").
    static func wordList(_ s: String) -> [String] {
        s.lowercased().replacingOccurrences(of: "’", with: "'")
            .components(separatedBy: CharacterSet.letters.union(.decimalDigits).union(CharacterSet(charactersIn: "'")).inverted)
            .filter { !$0.isEmpty }
    }

    /// The transcript split on spaces, as the recognizer wrote it.
    static func spaceWords(_ s: String) -> [Substring] {
        s.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" })
    }

    /// The transcript from its nth word on.
    static func wordsAfter(_ n: Int, in text: String) -> String {
        let parts = spaceWords(text)
        guard n > 0 else { return text.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard n < parts.count else { return "" }
        return parts[n...].joined(separator: " ")
    }

    static let fillers: Set<String> = ["um", "umm", "uh", "uhh", "er", "erm", "hmm", "mm", "mhm", "ah", "oh"]

    /// Words in what it heard that its own voice (leaking into the mic) doesn't account for. Fillers don't count.
    static func freshWordCount(heard: String, said: String) -> Int {
        var pool: [String: Int] = [:]
        for w in wordList(said) { pool[w, default: 0] += 1 }
        var fresh = 0
        for w in wordList(heard) where !fillers.contains(w) {
            if let n = pool[w], n > 0 { pool[w] = n - 1 } else { fresh += 1 }
        }
        return fresh
    }

    /// The recognizer started its transcript over (after a pause it sometimes drops what came before).
    static func startedOver(from old: String, to new: String) -> Bool {
        let a = wordList(old), b = wordList(new)
        guard a.count >= 3, !b.isEmpty, b.count * 2 <= a.count else { return false }
        return a.first != b.first
    }

    static func joined(_ a: String, _ b: String) -> String {
        let x = a.trimmingCharacters(in: .whitespacesAndNewlines)
        let y = b.trimmingCharacters(in: .whitespacesAndNewlines)
        if x.isEmpty { return y }
        if y.isEmpty { return x }
        return x + " " + y
    }

    /// Where a phrase occurs in a raw transcript (whole words, any case).
    static func matches(of phrase: String, in text: String) -> [Range<String.Index>] {
        let words = phrase.split(separator: " ").map { NSRegularExpression.escapedPattern(for: String($0)) }
        guard let re = try? NSRegularExpression(pattern: "\\b" + words.joined(separator: "[\\s,]+") + "\\b", options: [.caseInsensitive]) else { return [] }
        let ns = NSRange(text.startIndex..<text.endIndex, in: text)
        return re.matches(in: text.replacingOccurrences(of: "’", with: "'"), range: ns).compactMap { Range($0.range, in: text) }
    }

    static func forSpeech(_ s: String, limit: Int = 900) -> String {
        var t = s
        // Never read out file paths, long IDs or code: keep just the file or folder name.
        t = t.replacingOccurrences(of: #"(?:~|/(?:Users|Volumes|Applications|Library|System|private|tmp|var|opt|usr|etc|home))(?:/[^\s/"'`,;:()<>|]+)*/(\w[^\s/"'`,;:()<>|]*)/?"#,
                                   with: "$1", options: .regularExpression)
        t = t.replacingOccurrences(of: #"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: #"\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b"#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: "```[\\s\\S]*?```", with: " ", options: .regularExpression)
        t = t.replacingOccurrences(of: #"`([^`\n]{1,40})`"#, with: "$1", options: .regularExpression)
        t = t.replacingOccurrences(of: #"`[^`]*`"#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: "\\[([^\\]]+)\\]\\([^)]*\\)", with: "$1", options: .regularExpression)
        t = t.replacingOccurrences(of: "https?://\\S+", with: "a link", options: .regularExpression)
        t = t.replacingOccurrences(of: "[*_`#>|]", with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: "^\\s*[-•]\\s*", with: "", options: [.regularExpression, .anchored])
        t = t.replacingOccurrences(of: "\n\\s*[-•]\\s*", with: ". ", options: .regularExpression)
        t = t.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        return String(t.prefix(limit))
    }

    /// Pull complete sentences off the front of `buffer`, leaving any unfinished tail in place.
    static func takeSentences(_ buffer: inout String) -> [String] {
        var out: [String] = []
        while let r = buffer.range(of: "(?<=[.!?…])[\"')\\]]*\\s+|\\n+", options: .regularExpression) {
            let sentence = String(buffer[..<r.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            buffer = String(buffer[r.upperBound...])
            if !sentence.isEmpty { out.append(sentence) }
        }
        return out
    }

    static func tail(_ s: String, _ n: Int) -> String {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.count <= n ? t : "…" + String(t.suffix(n))
    }

    // MARK: where the sound goes

    enum Route { case speakers, headphones }

    /// Headphones (wired or Bluetooth) can't be heard by the mic, so there's no echo to cancel. Speakers can, built-in
    /// or not (a Bluetooth speaker or AirPlay counts as speakers).
    static func outputRoute() -> Route {
        AudioRoutes.outputIsAudibleToMic() ? .speakers : .headphones
    }

}

// MARK: - Talking while listening

/// Plays its voice through the same audio unit as the microphone with Apple's voice processing (echo
/// cancellation) on, so the microphone hears him and not the speakers. Runs only during a request.
@MainActor
final class Duplex {
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private var format: AVAudioFormat?
    private var current: Once?
    let mic = MicTap()
    private(set) var runs = 0

    var isRunning: Bool { engine?.isRunning ?? false }

    var currentEngine: AVAudioEngine? { engine }

    /// Start voice processing. Returns false, leaving nothing running, if this Mac or device won't do it.
    func start() -> Bool {
        if isRunning { return true }
        stop()
        var failure: NSError?
        // First with the mixer feeding the output in the voice-processing input's format, as Apple's sample does: the
        // voice unit refuses (-10875) when its client-side input and output formats don't match. Then the system's default
        // wiring, in case that's what this device wants. Each try gets a fresh engine: a failed one doesn't recover.
        for attempt in 1...2 {
            if attempt > 1 { usleep(150_000) } // the plain engine stopped a moment ago: give the hardware a beat
            let result = build(matchFormats: attempt == 1)
            if case .success(let inputFormat) = result {
                let route = AudioRoutes.snapshot()
                VoiceEvents.log("echo_cancel_state", ["state": "on", "attempt": attempt, "input": route.input, "output": route.output, "input_format": inputFormat])
                VoiceEvents.log("engine_start", ["source": "duplex", "device": route.input, "sample_rate": route.inputRate, "channels": 1, "policy": "voice_processing"])
                return true
            }
            if case .failure(let error) = result { failure = error as NSError }
        }
        let route = AudioRoutes.snapshot()
        NSLog("Echo cancellation didn't start: %@", failure?.localizedDescription ?? "unknown")
        VoiceEvents.log("echo_cancel_state", ["state": "failed", "reason": "start", "attempt": 2, "code": failure?.code ?? 0, "message": failure?.localizedDescription ?? "",
                                              "input": route.input, "output": route.output])
        return false
    }

    private func build(matchFormats: Bool) -> Result<String, Error> {
        let e = AVAudioEngine()
        do {
            try e.inputNode.setVoiceProcessingEnabled(true)
        } catch {
            NSLog("Echo cancellation unavailable: %@", error.localizedDescription)
            return .failure(error)
        }
        if #available(macOS 14.0, *) {
            // Don't turn his music down more than needed while it listens.
            e.inputNode.voiceProcessingOtherAudioDuckingConfiguration =
                AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
        }
        let input = e.inputNode.outputFormat(forBus: 0)
        guard let fmt = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1), input.sampleRate > 0, input.channelCount > 0 else {
            try? e.inputNode.setVoiceProcessingEnabled(false)
            return .failure(NSError(domain: "JarvisVoice", code: -1, userInfo: [NSLocalizedDescriptionKey: "invalid voice-processing format \(input)"]))
        }
        let p = AVAudioPlayerNode()
        e.attach(p)
        e.connect(p, to: e.mainMixerNode, format: fmt)
        // Mono at the input's rate, as in Apple's voice-processing sample. (Not the input's format itself: it can report
        // several channels with no layout, and AVAudioEngine raises an uncatchable exception on those.)
        if matchFormats, let mixed = AVAudioFormat(standardFormatWithSampleRate: input.sampleRate, channels: 1) {
            e.connect(e.mainMixerNode, to: e.outputNode, format: mixed)
        }
        let tap = mic
        e.inputNode.installTap(onBus: 0, bufferSize: 2048, format: nil) { buffer, _ in tap.feed(buffer) }
        e.prepare()
        do {
            try e.start()
        } catch {
            e.inputNode.removeTap(onBus: 0)
            try? e.inputNode.setVoiceProcessingEnabled(false)
            return .failure(error)
        }
        engine = e
        player = p
        format = fmt
        runs += 1
        return .success("\(Int(input.sampleRate)) Hz \(input.channelCount) ch")
    }

    func stop() {
        current?.fire()
        current = nil
        guard let e = engine else { return }
        VoiceEvents.log("echo_cancel_state", ["state": "off", "reason": "stopped"])
        player?.stop()
        e.inputNode.removeTap(onBus: 0)
        e.stop()
        try? e.inputNode.setVoiceProcessingEnabled(false)
        engine = nil
        player = nil
        format = nil
    }

    /// Play a clip and wait for it to finish. False if it can't be played here (the caller uses another player).
    func play(_ pcm: AVAudioPCMBuffer) async -> Bool {
        guard let e = engine, e.isRunning, let p = player, let fmt = format, pcm.format == fmt else { return false }
        let once = Once()
        current = once
        let seconds = Double(pcm.frameLength) / fmt.sampleRate + 2
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            once.set(cont)
            p.scheduleBuffer(pcm, completionCallbackType: .dataPlayedBack) { _ in once.fire() }
            if !p.isPlaying { p.play() }
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { once.fire() }
        }
        if current === once { current = nil }
        return true
    }

    func stopPlayback() {
        player?.stop()
        current?.fire()
        current = nil
    }

    /// The voice worker's 16-bit mono WAV as a float buffer the player node can schedule.
    nonisolated static func pcmBuffer(wav input: Data) -> AVAudioPCMBuffer? {
        let data = Data(input)
        guard data.count > 44, data.prefix(4) == Data("RIFF".utf8), data.subdata(in: 8..<12) == Data("WAVE".utf8) else { return nil }
        func u16(_ i: Int) -> Int { Int(data[i]) | Int(data[i + 1]) << 8 }
        func u32(_ i: Int) -> Int { u16(i) | u16(i + 2) << 16 }
        var pos = 12
        var tag = 0, channels = 0, rate = 0, bits = 0
        var pcm: Range<Int>?
        while pos + 8 <= data.count {
            let id = String(decoding: data.subdata(in: pos..<pos + 4), as: UTF8.self)
            let size = u32(pos + 4)
            let body = pos + 8
            if id == "fmt ", body + 16 <= data.count {
                tag = u16(body)
                channels = u16(body + 2)
                rate = u32(body + 4)
                bits = u16(body + 14)
            } else if id == "data" {
                pcm = body..<min(data.count, body + size)
                break
            }
            pos = body + size + (size & 1)
        }
        guard tag == 1, bits == 16, channels == 1, rate > 0, let range = pcm, range.count >= 2 else { return nil }
        let frames = range.count / 2
        guard let fmt = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1),
              let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(frames)),
              let out = buf.floatChannelData?[0] else { return nil }
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            for i in 0..<frames {
                let v = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: range.lowerBound + i * 2, as: Int16.self))
                out[i] = Float(v) / 32768
            }
        }
        buf.frameLength = AVAudioFrameCount(frames)
        return buf
    }

    /// Loudness every 50 ms, 0…1, to animate the reactor while the clip plays.
    nonisolated static func envelope(_ pcm: AVAudioPCMBuffer) -> [Float] {
        guard let x = pcm.floatChannelData?[0] else { return [] }
        let n = Int(pcm.frameLength)
        let step = max(1, Int(pcm.format.sampleRate * 0.05))
        var out: [Float] = []
        var i = 0
        while i < n {
            let end = min(n, i + step)
            var sum: Float = 0
            for j in i..<end { sum += x[j] * x[j] }
            let rms = sqrt(sum / Float(end - i))
            let db = 20 * log10(max(rms, 1e-6))
            out.append(max(0, min(1, (db + 45) / 45)))
            i = end
        }
        return out
    }
}

/// Hands microphone audio to whichever recognizer is listening and works out whether it's a voice. Called on the audio thread.
final class MicTap: @unchecked Sendable {
    private let lock = NSLock()
    private var _sink: ((AVAudioPCMBuffer) -> Void)?
    private var _buffers = 0
    private var _lastBufferAt = Date.distantPast
    private let vad = VoiceActivityDetector()
    private let vadLock = NSLock()
    var onReading: ((VoiceActivityDetector.Reading) -> Void)?

    var sink: ((AVAudioPCMBuffer) -> Void)? {
        get { lock.lock(); defer { lock.unlock() }; return _sink }
        set { lock.lock(); _sink = newValue; lock.unlock() }
    }

    /// How many buffers have arrived (to notice a microphone that never delivers).
    var buffers: Int { lock.lock(); defer { lock.unlock() }; return _buffers }
    var lastBufferAt: Date { lock.lock(); defer { lock.unlock() }; return _lastBufferAt }

    func feed(_ buffer: AVAudioPCMBuffer) {
        let mono = MicTap.firstChannel(buffer)
        lock.lock()
        let s = _sink
        _buffers += 1
        _lastBufferAt = Date()
        lock.unlock()
        s?(mono)
        guard let data = mono.floatChannelData?[0] else { return }
        vadLock.lock()
        let reading = vad.process(data, count: Int(mono.frameLength), sampleRate: mono.format.sampleRate)
        vadLock.unlock()
        onReading?(reading)
    }

    /// Voice processing can report several channels; the processed voice is the first.
    static func firstChannel(_ b: AVAudioPCMBuffer) -> AVAudioPCMBuffer {
        guard b.format.channelCount > 1, let src = b.floatChannelData,
              let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: b.format.sampleRate, channels: 1, interleaved: false),
              let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: b.frameLength),
              let dst = out.floatChannelData else { return b }
        out.frameLength = b.frameLength
        dst[0].update(from: src[0], count: Int(b.frameLength))
        return out
    }
}

/// Resumes a continuation exactly once, whichever happens first (finished, stopped, or timed out).
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var cont: CheckedContinuation<Void, Never>?
    private var fired = false

    func set(_ c: CheckedContinuation<Void, Never>) {
        lock.lock()
        if fired {
            lock.unlock()
            c.resume()
            return
        }
        cont = c
        lock.unlock()
    }

    func fire() {
        lock.lock()
        let c = cont
        cont = nil
        fired = true
        lock.unlock()
        c?.resume()
    }
}

final class PlayerDelegate: NSObject, AVAudioPlayerDelegate {
    var onFinish: (() -> Void)?
    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) { onFinish?() }
    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) { onFinish?() }
}

/// A soft bansuri-like note, made on the fly (no sound files): a breathy start, a little vibrato.
@MainActor
enum Flute {
    enum Kind { case call, work }

    private static var player: AVAudioPlayer?
    /// "I'm listening": D5 sliding up to A5.
    private static let callSound = Flute.wav(notes: [(587.33, 0.1), (880.0, 0.3)], volume: 0.26)
    /// "On it": one quieter E5.
    private static let workSound = Flute.wav(notes: [(659.25, 0.2)], volume: 0.13)

    /// Play it now. False if it couldn't be played (the caller uses the Mac's sound instead).
    static func play(_ kind: Kind) -> Bool {
        guard let p = try? AVAudioPlayer(data: kind == .call ? callSound : workSound) else { return false }
        player = p
        p.prepareToPlay()
        return p.play()
    }

    /// 16-bit mono WAV of the notes played legato (each glides into the next over 25 ms), then a short release.
    nonisolated static func wav(notes: [(freq: Double, seconds: Double)], volume: Double, rate: Double = 44_100) -> Data {
        guard !notes.isEmpty else { return Data() }
        var starts: [Double] = []
        var end = 0.0
        for note in notes {
            starts.append(end)
            end += note.seconds
        }
        let release = 0.12
        let count = Int((end + release) * rate)
        var samples = [Int16](repeating: 0, count: count)
        var phase = 0.0
        var breath = 0.0
        var seed: UInt32 = 0x2545_F491
        for i in 0..<count {
            let t = Double(i) / rate
            var k = 0
            while k + 1 < starts.count, t >= starts[k + 1] { k += 1 }
            var f = notes[k].freq
            if k + 1 < starts.count, starts[k + 1] - t < 0.025 {
                let a = 1 - (starts[k + 1] - t) / 0.025
                f += (notes[k + 1].freq - f) * a
            }
            let vibrato = 1 + 0.006 * sin(2 * Double.pi * 5.2 * t) * min(1, t / 0.12)
            phase += 2 * Double.pi * f * vibrato / rate
            let attack = min(1, t / 0.035)
            let fade = t < end ? 1 : max(0, 1 - (t - end) / release)
            let env = attack * fade
            seed = seed &* 1_664_525 &+ 1_013_904_223
            let white = Double(seed) / 2_147_483_648 - 1
            breath += (white - breath) * 0.18
            let air = breath * (0.05 + 0.12 * max(0, 1 - t / 0.08))
            let tone = sin(phase) + 0.2 * sin(2 * phase) + 0.06 * sin(3 * phase)
            let v = (tone * 0.8 + air) * env * volume
            samples[i] = Int16(max(-1, min(1, v)) * 32_000)
        }
        var d = Data()
        func put32(_ x: UInt32) { d.append(contentsOf: [UInt8(x & 0xFF), UInt8((x >> 8) & 0xFF), UInt8((x >> 16) & 0xFF), UInt8(x >> 24)]) }
        func put16(_ x: UInt16) { d.append(contentsOf: [UInt8(x & 0xFF), UInt8(x >> 8)]) }
        let bytes = UInt32(count * 2)
        d.append(contentsOf: Array("RIFF".utf8)); put32(36 + bytes); d.append(contentsOf: Array("WAVE".utf8))
        d.append(contentsOf: Array("fmt ".utf8)); put32(16); put16(1); put16(1); put32(UInt32(rate)); put32(UInt32(rate) * 2); put16(2); put16(16)
        d.append(contentsOf: Array("data".utf8)); put32(bytes)
        for s in samples { put16(UInt16(bitPattern: s)) }
        return d
    }
}

final class SpeechDelegate: NSObject, AVSpeechSynthesizerDelegate {
    var onFinish: (() -> Void)?
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { onFinish?() }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { onFinish?() }
}

// MARK: - The feather

/// Krishna's colors: night blue, peacock green and turquoise, and gold.
enum Palette {
    static let gold = Color(red: 0.91, green: 0.78, blue: 0.44)
    static let ink = Color(red: 0.96, green: 0.94, blue: 0.89)
    static let night = Color(red: 0.055, green: 0.094, blue: 0.235)
    static let deep = Color(red: 0.035, green: 0.157, blue: 0.235)

    /// The glow around the eye: turquoise listening, saffron working, blue speaking, lotus pink asking.
    static func glow(_ s: JState) -> Color {
        switch s {
        case .listening: return Color(red: 0.25, green: 0.88, blue: 0.82)
        case .thinking: return Color(red: 0.95, green: 0.70, blue: 0.24)
        case .speaking: return Color(red: 0.34, green: 0.55, blue: 1.0)
        case .confirming: return Color(red: 0.93, green: 0.41, blue: 0.59)
        case .offline: return Color(red: 0.55, green: 0.55, blue: 0.6)
        case .idle: return Color(red: 0.47, green: 0.78, blue: 0.71)
        }
    }

    static func rgb(_ r: Double, _ g: Double, _ b: Double, _ a: Double = 1) -> Color {
        Color(red: r, green: g, blue: b, opacity: a)
    }
}

/// The feather's shape, in units of its length: the quill's base at (0, 0), the tip at y = -1.
/// Built once. Barbs are curves from the shaft out to a teardrop around the eye; below the eye
/// they thin out into loose strands, and the bottom of the quill is bare.
enum Feather {
    static let eye = CGPoint(x: 0, y: -0.755)
    static let vaneCenterY: CGFloat = -0.735
    static let vaneRx: CGFloat = 0.215
    static let vaneRyTop: CGFloat = 0.255
    static let vaneRyBottom: CGFloat = 0.31

    static func shaftX(_ y: CGFloat) -> CGFloat { 0.025 * sin(CGFloat.pi * min(1, -y / 0.97)) }

    struct Curves {
        var vane = Path()
        var wisps = Path()
        var shaft = Path()
    }

    static let curves: Curves = build()

    /// The same small generator everywhere (the app icon is drawn from it too), so the feather looks the same.
    struct Seeded {
        var s: UInt32
        mutating func next() -> CGFloat {
            s = s &* 1_664_525 &+ 1_013_904_223
            return CGFloat(s) / 4_294_967_296
        }
    }

    private static func inVane(_ x: CGFloat, _ y: CGFloat) -> Bool {
        let ry = y < vaneCenterY ? vaneRyTop : vaneRyBottom
        let dx = x / vaneRx
        let dy = (y - vaneCenterY) / ry
        return dx * dx + dy * dy <= 1
    }

    private static func build() -> Curves {
        var r = Seeded(s: 11)
        var c = Curves()
        c.shaft.move(to: .zero)
        var y: CGFloat = 0
        while y >= -0.9 {
            c.shaft.addLine(to: CGPoint(x: shaftX(y), y: y))
            y -= 0.02
        }
        // The vane: barbs reaching out to the teardrop, flatter low down and steeper toward the tip.
        let yStart = vaneCenterY + vaneRyBottom * 0.9
        let yEnd = vaneCenterY - vaneRyTop * 0.93
        let n = 48
        for i in 0..<n {
            let s = CGFloat(i) / CGFloat(n - 1)
            let y0 = yStart + (yEnd - yStart) * s
            for side in [CGFloat(-1), CGFloat(1)] {
                let x0 = shaftX(y0)
                let ang = (64 - 46 * s + (r.next() - 0.5) * 7) * CGFloat.pi / 180
                let dx = sin(ang) * side
                let dy = -cos(ang)
                var lo: CGFloat = 0
                var hi: CGFloat = 1
                for _ in 0..<22 {
                    let mid = (lo + hi) / 2
                    if inVane(x0 + dx * mid, y0 + dy * mid) { lo = mid } else { hi = mid }
                }
                let len = lo * (0.93 + r.next() * 0.1)
                let bend = 0.16 + 0.06 * r.next()
                c.vane.move(to: CGPoint(x: x0, y: y0))
                c.vane.addQuadCurve(to: CGPoint(x: x0 + dx * len, y: y0 + dy * len - len * bend * 0.35),
                                    control: CGPoint(x: x0 + dx * len * 0.5, y: y0 + dy * len * 0.5 - len * bend))
            }
        }
        // Loose strands along the middle of the quill, with gaps.
        let m = 15
        for i in 0..<m {
            let s = CGFloat(i) / CGFloat(m - 1)
            for side in [CGFloat(-1), CGFloat(1)] {
                if r.next() < 0.18 { continue }
                let y0 = -(0.16 + 0.31 * s) + (r.next() - 0.5) * 0.012
                let x0 = shaftX(y0)
                let len = (0.06 + 0.13 * s) * (0.8 + r.next() * 0.4)
                let ang = (58 - 14 * s + (r.next() - 0.5) * 12) * CGFloat.pi / 180
                let dx = sin(ang) * side
                let dy = -cos(ang)
                let bend = 0.25 + 0.15 * r.next()
                c.wisps.move(to: CGPoint(x: x0, y: y0))
                c.wisps.addQuadCurve(to: CGPoint(x: x0 + dx * len, y: y0 + dy * len - len * bend * 0.5),
                                     control: CGPoint(x: x0 + dx * len * 0.5, y: y0 + dy * len * 0.5 - len * bend))
            }
        }
        return c
    }

    /// The dark blue heart of the eye: round on top, a small notch at the bottom where the shaft comes in.
    static func heart(_ c: CGPoint, _ a: CGFloat, _ b: CGFloat) -> Path {
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: c.x + x * a, y: c.y + y * b) }
        var path = Path()
        path.move(to: p(0, 0.78))
        path.addCurve(to: p(-0.44, 1), control1: p(-0.08, 0.93), control2: p(-0.24, 1))
        path.addCurve(to: p(-1, 0.08), control1: p(-0.8, 1), control2: p(-1, 0.62))
        path.addCurve(to: p(0, -1), control1: p(-1, -0.58), control2: p(-0.56, -1))
        path.addCurve(to: p(1, 0.08), control1: p(0.56, -1), control2: p(1, -0.58))
        path.addCurve(to: p(0.44, 1), control1: p(1, 0.62), control2: p(0.8, 1))
        path.addCurve(to: p(0, 0.78), control1: p(0.24, 1), control2: p(0.08, 0.93))
        path.closeSubpath()
        return path
    }

    static func ellipse(_ c: CGPoint, _ rx: CGFloat, _ ry: CGFloat) -> Path {
        Path(ellipseIn: CGRect(x: c.x - rx, y: c.y - ry, width: rx * 2, height: ry * 2))
    }
}

/// Smoothed motion, advanced once per frame. A class so the Canvas can update it while drawing.
final class FeatherModel {
    var level = 0.0      // how bright the eye is (his voice while listening, its voice while speaking)
    var sway = 0.0       // radians, around the quill's base
    var shimmer = 0.0    // where the band of light is on its way up (0…1)
    var shimmerOn = 0.0  // fades the band in while it works and out after
    var last: Date?

    func step(_ now: Date, state: JState, input: Double) {
        let dt = min(0.1, max(0, last.map { now.timeIntervalSince($0) } ?? 0))
        last = now
        let t = now.timeIntervalSinceReferenceDate
        var target: Double
        switch state {
        case .listening: target = 0.15 + input * 0.85
        case .speaking: target = input > 0.01 ? 0.2 + input * 0.8 : 0.4 + 0.2 * abs(sin(t * 5))
        case .thinking: target = 0.3 + 0.15 * sin(t * 2.6)
        case .confirming: target = 0.3 + 0.25 * abs(sin(t * 2.2))
        case .idle: target = 0.12 + 0.05 * sin(t * 1.2)
        case .offline: target = 0.03
        }
        level += (target - level) * min(1, dt * 9)
        // A gentle sway, a little livelier while someone is talking.
        let amp = state == .offline ? 0 : 0.022 + level * 0.03
        let talk = state == .listening || state == .speaking ? 0.012 * level * sin(t * 6.5) : 0
        sway = amp * sin(t * 1.3) + talk
        // While it works, light runs up the feather.
        shimmerOn += ((state == .thinking ? 1 : 0) - shimmerOn) * min(1, dt * 4)
        shimmer = (shimmer + dt / 1.6).truncatingRemainder(dividingBy: 1)
    }
}

/// The peacock feather: its eye glows with the state, it sways, and gold light runs up it while it works.
struct FeatherView: View {
    let state: JState
    let input: Double
    var live = true
    @State private var model = FeatherModel()

    /// Leaning toward the words beside it.
    static let tilt = 0.13

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 40.0, paused: !live)) { timeline in
            Canvas { ctx, size in
                model.step(timeline.date, state: state, input: input)
                FeatherView.draw(&ctx, size: size, state: state, model: model)
            }
        }
    }

    static func draw(_ ctx: inout GraphicsContext, size: CGSize, state: JState, model m: FeatherModel) {
        func rgb(_ r: Double, _ gr: Double, _ b: Double, _ a: Double = 1) -> Color { Palette.rgb(r, gr, b, a) }
        let H = size.height * 0.9
        var g = ctx
        if state == .offline {
            g.addFilter(.saturation(0.15))
            g.opacity = 0.7
        }
        g.translateBy(x: size.width * 0.36, y: size.height - 4)
        g.rotate(by: .radians(tilt + m.sway))
        g.scaleBy(x: H, y: H)
        let lv = m.level
        let E = Feather.eye
        let curves = Feather.curves

        // The glow behind the eye.
        let glow = Palette.glow(state)
        g.fill(Feather.ellipse(E, 0.3, 0.3),
               with: .radialGradient(Gradient(colors: [glow.opacity(0.42 + lv * 0.4), glow.opacity(0)]),
                                     center: E, startRadius: 0.03, endRadius: 0.3))
        // The quill, and the loose strands below the eye.
        g.stroke(curves.shaft, with: .color(rgb(0.93, 0.88, 0.70, 0.9)), style: StrokeStyle(lineWidth: 0.013, lineCap: .round))
        let strands = Gradient(stops: [
            Gradient.Stop(color: rgb(0.84, 0.75, 0.38, 0), location: 0),
            Gradient.Stop(color: rgb(0.81, 0.73, 0.36, 0.6), location: 0.35),
            Gradient.Stop(color: rgb(0.63, 0.72, 0.27, 0.8), location: 1),
        ])
        g.stroke(curves.wisps, with: .linearGradient(strands, startPoint: CGPoint(x: 0, y: -0.1), endPoint: CGPoint(x: 0, y: -0.55)),
                 style: StrokeStyle(lineWidth: 0.0062, lineCap: .round))
        // The vane: green near the eye, gold at the tips.
        let vane = Gradient(stops: [
            Gradient.Stop(color: rgb(0.16, 0.59, 0.43, 0.95), location: 0),
            Gradient.Stop(color: rgb(0.47, 0.69, 0.27, 0.92), location: 0.42),
            Gradient.Stop(color: rgb(0.83, 0.67, 0.31, 0.88), location: 0.75),
            Gradient.Stop(color: rgb(0.78, 0.59, 0.27, 0.6), location: 1),
        ])
        g.stroke(curves.vane, with: .radialGradient(vane, center: E, startRadius: 0, endRadius: 0.34),
                 style: StrokeStyle(lineWidth: 0.0056, lineCap: .round))
        // While it works: a band of light running up the feather.
        if m.shimmerOn > 0.02 {
            let y = CGFloat(0.05 - m.shimmer * 1.15)
            var s = g
            s.blendMode = .plusLighter
            s.opacity = m.shimmerOn
            let band = Gradient(stops: [
                Gradient.Stop(color: rgb(1, 0.9, 0.59, 0), location: 0),
                Gradient.Stop(color: rgb(1, 0.93, 0.67, 0.75), location: 0.5),
                Gradient.Stop(color: rgb(1, 0.9, 0.59, 0), location: 1),
            ])
            let light = GraphicsContext.Shading.linearGradient(band, startPoint: CGPoint(x: 0, y: y + 0.14), endPoint: CGPoint(x: 0, y: y - 0.14))
            s.stroke(curves.vane, with: light, style: StrokeStyle(lineWidth: 0.008, lineCap: .round))
            s.stroke(curves.wisps, with: light, style: StrokeStyle(lineWidth: 0.008, lineCap: .round))
        }
        // The eye: bronze, green and turquoise rings around a blue heart, brighter as the voice rises.
        let k = CGFloat(1 + lv * 0.07)
        func ring(_ dy: CGFloat, _ rx: CGFloat, _ ry: CGFloat, _ inner: Color, _ outer: Color) {
            let c = CGPoint(x: E.x, y: E.y + dy)
            g.fill(Feather.ellipse(c, rx * k, ry * k),
                   with: .radialGradient(Gradient(colors: [inner, outer]), center: c, startRadius: 0, endRadius: max(rx, ry) * k))
        }
        ring(0, 0.122, 0.136, rgb(0.83, 0.63, 0.27), rgb(0.53, 0.34, 0.11))
        ring(0.008, 0.098, 0.110, rgb(0.25, 0.75, 0.53), rgb(0.09, 0.48, 0.33))
        ring(0.015, 0.077, 0.087, rgb(0.55, 0.94, 0.89), rgb(0.15, 0.70, 0.76))
        let hc = CGPoint(x: E.x, y: E.y + 0.024)
        g.fill(Feather.heart(hc, 0.058 * k, 0.064 * k), with: .color(rgb(0.79, 0.64, 0.29)))
        let blue = Gradient(stops: [
            Gradient.Stop(color: rgb(0.31, 0.49, 1), location: 0),
            Gradient.Stop(color: rgb(0.14, 0.25, 0.72), location: 0.55),
            Gradient.Stop(color: rgb(0.05, 0.10, 0.36), location: 1),
        ])
        g.fill(Feather.heart(hc, 0.052 * k, 0.058 * k),
               with: .radialGradient(blue, center: CGPoint(x: E.x - 0.012, y: E.y + 0.012), startRadius: 0, endRadius: 0.07 * k))
        g.fill(Feather.ellipse(CGPoint(x: E.x - 0.018, y: E.y), 0.014 * k, 0.009 * k), with: .color(Color.white.opacity(0.28 + lv * 0.3)))
    }
}

/// What he said, what it's doing, or what it answered: a small night-blue card with a gold edge.
struct CaptionPill: View {
    let text: String
    let glow: Color

    var body: some View {
        HStack(spacing: 0) {
            Text(text)
                .font(.system(size: 13.5))
                .foregroundColor(Palette.ink)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 15)
                .padding(.vertical, 9)
                .background(
                    ZStack {
                        RoundedRectangle(cornerRadius: 17, style: .continuous).fill(.ultraThinMaterial)
                        RoundedRectangle(cornerRadius: 17, style: .continuous)
                            .fill(LinearGradient(colors: [Palette.night.opacity(0.9), Palette.deep.opacity(0.86)],
                                                 startPoint: .topLeading, endPoint: .bottomTrailing))
                    }
                )
                .overlay(RoundedRectangle(cornerRadius: 17, style: .continuous).strokeBorder(Palette.gold.opacity(0.5), lineWidth: 1))
                .shadow(color: glow.opacity(0.45), radius: 12)
            Spacer(minLength: 0)
        }
    }
}

// MARK: - The pill (top of the screen): a black capsule, like the Dynamic Island

/// The pill's colours: one soft glowing dot says what Kai is doing (the same blue, green and red as the board), on a
/// black capsule that grows out of the top of the screen.
enum Board {
    static let ink = Color.black
    static let text = Color(red: 0.961, green: 0.961, blue: 0.969)       // #f5f5f7
    static let dim = Color(red: 0.631, green: 0.631, blue: 0.651)        // #a1a1a6
    static let blue = Color(red: 0.039, green: 0.518, blue: 1.000)       // #0a84ff
    static let sky = Color(red: 0.392, green: 0.824, blue: 1.000)        // #64d2ff
    static let green = Color(red: 0.188, green: 0.820, blue: 0.345)      // #30d158
    static let red = Color(red: 1.000, green: 0.271, blue: 0.227)        // #ff453a
    static let violet = Color(red: 0.749, green: 0.353, blue: 0.949)     // #bf5af2
    static let off = Color(red: 0.388, green: 0.388, blue: 0.400)        // #636366

    /// What the dot says: its word, its colour, and the colour the bars take.
    struct Lamp: Equatable {
        let word: String
        let fill: Color
        let ink: Color
        let signal: Color
    }

    /// Blue while it listens, violet while it thinks, white while it answers, red when it needs his yes or no.
    static func lamp(_ s: JState) -> Lamp {
        switch s {
        case .listening: return Lamp(word: "Listening", fill: sky, ink: text, signal: sky)
        case .thinking: return Lamp(word: "Working", fill: violet, ink: text, signal: violet)
        case .speaking: return Lamp(word: "Speaking", fill: text, ink: text, signal: text)
        case .confirming: return Lamp(word: "Needs you", fill: red, ink: red, signal: red)
        case .idle: return Lamp(word: "Ready", fill: blue, ink: dim, signal: blue.opacity(0.6))
        case .offline: return Lamp(word: "Offline", fill: off, ink: dim, signal: off)
        }
    }

    /// San Francisco, rounded for the little word, plain for what's said.
    static func dot(_ size: CGFloat) -> Font { .system(size: size, weight: .semibold, design: .rounded) }
    static func read(_ size: CGFloat) -> Font { .system(size: size, weight: .medium) }

    /// Kept so older builds' calls still compile; the pill no longer uses a bundled face.
    static func registerFont() {}
}

/// The pill's size right now (measured by SwiftUI), so clicks land on it and pass through everywhere else.
enum PillMetrics { static var size = CGSize.zero }

struct PillSizeKey: PreferenceKey {
    static var defaultValue: CGSize = .zero
    static func reduce(value: inout CGSize, nextValue: () -> CGSize) { value = nextValue() }
}

/// The dot at the left of the pill: a soft glowing light in the state's colour. Waiting on his yes or no, it breathes
/// (still, if he's asked for less motion), and says so in a word.
struct LampPlate: View {
    let lamp: Board.Lamp
    let flashing: Bool
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        HStack(spacing: 7) {
            if flashing && !still {
                TimelineView(.animation) { tl in
                    let t = tl.date.timeIntervalSinceReferenceDate
                    light(0.55 + 0.45 * (0.5 + 0.5 * sin(t * 3.2)))
                }
            } else {
                light(1)
            }
            if flashing {
                Text(lamp.word).font(Board.dot(12)).foregroundColor(lamp.ink).fixedSize()
            }
        }
        .padding(.leading, 4)
    }

    private func light(_ level: Double) -> some View {
        Circle()
            .fill(RadialGradient(colors: [lamp.fill, lamp.fill.opacity(0.75)], center: .center, startRadius: 0, endRadius: 6))
            .frame(width: 10, height: 10)
            .shadow(color: lamp.fill.opacity(0.8 * level), radius: 6)
            .opacity(0.6 + 0.4 * level)
    }
}

/// The loudness the bars follow: written by the microphone and the voice meter, read by the bars once per frame.
/// A plain class, so writing to it redraws nothing by itself. Main thread only.
final class LevelFeed {
    var mic: Float = 0
    var out: Float = 0
}

/// Eases the bars toward the measured loudness, like a level meter: up fast, down slower. The measurements arrive in
/// steps (one per audio buffer); this is what turns them into continuous motion.
final class LevelFollower {
    private var value = 0.0
    private var last = 0.0

    func step(toward target: Double, at t: Double) -> Double {
        let dt = min(0.1, max(0, t - last))
        last = t
        let rate = target > value ? 30.0 : 11.0
        value += (target - value) * (1 - exp(-dt * rate))
        return value
    }
}

/// Five bars that move with whoever is talking (his voice while listening, its voice while speaking),
/// a slow wave while it works, a gentle pulse while it waits for his yes or no. Square, like a level meter.
struct VoiceBars: View {
    let state: JState
    let feed: LevelFeed
    /// The microphone has his voice on it (while listening, the bars only run then).
    let hearing: Bool
    let color: Color
    @State private var follow = LevelFollower()

    var body: some View {
        // Paused when nothing's happening: a pinned pill otherwise redraws all day. While it runs it draws at the
        // display's own rate, in one Canvas: five rectangles, no layout pass. (It used to be five views resized 30 times
        // a second from a level that itself only changed 20 times a second, which is why the bars stepped.)
        TimelineView(.animation(paused: state == .idle || state == .offline || (state == .listening && !hearing))) { timeline in
            Canvas { ctx, size in
                let t = timeline.date.timeIntervalSinceReferenceDate
                let level = follow.step(toward: Double(state == .speaking ? feed.out : feed.mic), at: t)
                for i in 0..<5 {
                    let h = height(i, t, level)
                    ctx.fill(Path(roundedRect: CGRect(x: CGFloat(i) * 5, y: (size.height - h) / 2, width: 3, height: h), cornerRadius: 1.5), with: .color(color))
                }
            }
            .frame(width: 23, height: 20)
        }
    }

    private func height(_ i: Int, _ t: Double, _ level: Double) -> CGFloat {
        let phase = Double(i) * 0.9
        let shape = [0.55, 0.85, 1.0, 0.85, 0.55][i]
        switch state {
        case .listening, .speaking:
            let lv = max(0.1, min(1, level))
            let wobble = 0.6 + 0.4 * sin(t * 9 + phase)
            return CGFloat(4 + 15 * lv * wobble * shape)
        case .thinking:
            return CGFloat(4 + 9 * (0.5 + 0.5 * sin(t * 4.2 - phase)) * shape)
        case .confirming:
            return CGFloat(5 + 5 * (0.5 + 0.5 * sin(t * 3)) * shape)
        case .idle, .offline:
            return 4
        }
    }
}

/// The pill: a black capsule at the top center of the screen, like the Dynamic Island. A glowing dot says what Kai is
/// doing, the bars move with whoever is talking, and the words are what he's saying or what Kai answers. It grows out
/// of the top when called, stretches to fit, and shrinks back when it's done.
struct PillView: View {
    @ObservedObject var c: Controller

    var body: some View {
        let lamp = Board.lamp(c.state)
        let tall = !c.caption.isEmpty
        HStack(alignment: .center, spacing: 10) {
            LampPlate(lamp: lamp, flashing: c.state == .confirming)
            VoiceBars(state: c.state, feed: c.levels, hearing: c.hearing, color: lamp.signal)
            if tall {
                Text(c.caption)
                    .font(Board.read(13))
                    .foregroundColor(Board.text)
                    .lineLimit(3)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .transition(.opacity)
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, tall ? 16 : 14)
        .padding(.vertical, tall ? 10 : 8)
        .frame(minHeight: 38)
        // One flat black shape, so its shadow is drawn once and kept (the bars and words move above it, not in it).
        .background(
            RoundedRectangle(cornerRadius: tall ? 20 : 19, style: .continuous)
                .fill(Board.ink)
                .shadow(color: Color.black.opacity(0.45), radius: 14, x: 0, y: 6)
        )
        .overlay(RoundedRectangle(cornerRadius: tall ? 20 : 19, style: .continuous).strokeBorder(Color.white.opacity(0.07), lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .onTapGesture { c.toggle() }
        .background(GeometryReader { g in Color.clear.preference(key: PillSizeKey.self, value: g.size) })
        .animation(.spring(response: 0.38, dampingFraction: 0.8), value: c.caption)
        .animation(.easeInOut(duration: 0.3), value: c.state)
    }
}

/// What the panel shows: the pill, hanging from the top center.
struct HUDView: View {
    @ObservedObject var c: Controller

    static let size = CGSize(width: 560, height: 150)
    /// Widest the pill gets (the rest of the panel is empty and lets clicks through).
    static let maxPillWidth: CGFloat = 500

    var body: some View {
        let up = c.visible
        ZStack(alignment: .top) {
            if up {
                PillView(c: c)
                    .transition(.asymmetric(
                        insertion: AnyTransition.scale(scale: 0.4, anchor: .top).combined(with: .opacity),
                        removal: AnyTransition.scale(scale: 0.6, anchor: .top).combined(with: .opacity)))
            }
        }
        .frame(width: HUDView.maxPillWidth, alignment: .top)
        .frame(width: HUDView.size.width, height: HUDView.size.height, alignment: .top)
        .animation(up ? .spring(response: 0.42, dampingFraction: 0.7) : .easeIn(duration: 0.2), value: up)
        .onPreferenceChange(PillSizeKey.self) { size in
            PillMetrics.size = up ? size : .zero
        }
        .environment(\.colorScheme, .dark)
    }
}

// MARK: - App

final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let controller = Controller()
    let control = ControlServer()
    var panel: FloatingPanel!
    var statusItem: NSStatusItem!
    var hotKeyRef: EventHotKeyRef?
    var hudHotKeyRef: EventHotKeyRef?
    var visibleWatch: AnyCancellable?
    var nameWatch: AnyCancellable?
    var talkItem: NSMenuItem?
    var wakeItem: NSMenuItem?
    var pushItem: NSMenuItem?
    var echoItem: NSMenuItem?
    var pinItem: NSMenuItem?
    var fluteItem: NSMenuItem?
    var announceItem: NSMenuItem?
    var hideWork: DispatchWorkItem?
    var mouseTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        signal(SIGPIPE, SIG_IGN)
        Board.registerFont()
        makePanel()
        makeMenu()
        registerHotKey()
        // The feather comes up when he calls it and goes away when it's done.
        visibleWatch = controller.$visible.removeDuplicates().sink { [weak self] v in
            Task { @MainActor in self?.showFeather(v) }
        }
        nameWatch = controller.$name.sink { [weak self] n in
            Task { @MainActor in
                self?.wakeItem?.title = "Listen for “\(n)” (wake word)"
                self?.talkItem?.title = "Talk to \(n)  ⌥Space"
            }
        }
        VoiceEvents.log("app_start", ["pid": Int(ProcessInfo.processInfo.processIdentifier)])
        ControlServer.evictOtherInstances()
        control.start()
        controller.start()
        DashboardPanel.shared.start(base: serverBase)
        AskPanel.shared.start(base: serverBase)
        HudOverlay.shared.start(base: serverBase, controller: controller)
        KaiHands.shared.start()
        KaiSpace.shared.start(base: serverBase)
        TakeoverPanel.shared.start(base: serverBase) { [weak self] up in
            // The pill stays above the big screen, so he can keep talking to Kai over it.
            self?.panel?.level = up ? TakeoverPanel.pillLevel : .floating
        }
        watchDesktops()
        // After the microphone/speech prompts, ask for the two permissions the hands need.
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { Hands.requestPermissionsIfNeeded() }
    }

    func makePanel() {
        let size = HUDView.size
        panel = FloatingPanel(contentRect: NSRect(origin: .zero, size: size),
                              styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
                              backing: .buffered, defer: false)
        panel.level = TakeoverPanel.isUp ? TakeoverPanel.pillLevel : .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false // the pill draws its own shadow
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = false
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.sharingType = .none // keep it out of its own screenshots
        let host = NSHostingView(rootView: HUDView(c: controller))
        host.frame = NSRect(origin: .zero, size: size)
        panel.contentView = host
        positionPanel()
        if controller.visible { showFeather(true) }
    }

    /// Whenever the desktop, the display or the machine's state changes, make sure the pill is where he is.
    func watchDesktops() {
        let workspace = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.didWakeNotification] {
            workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.keepPillOnThisDesktop() }
            }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.positionPanel()
                self?.keepPillOnThisDesktop()
            }
        }
    }

    /// A long-running window can end up on only some desktops, even with canJoinAllSpaces set. Ordering it front, hiding
    /// and showing it, and setting the behaviour again all fail to bring it back (tested); a new window does. Checked
    /// again a moment later, because the answer can lag behind the desktop-switch animation.
    func keepPillOnThisDesktop(recheck: Bool = true) {
        if controller.visible, !panel.isOnActiveSpace {
            let old = panel
            makePanel()
            old?.orderOut(nil)
            old?.contentView = nil
            VoiceEvents.log("pill_rebuilt", [:])
        }
        guard recheck else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            MainActor.assumeIsolated { self?.keepPillOnThisDesktop(recheck: false) }
        }
    }

    /// Top center of the screen he's using, just under the menu bar (or the notch).
    func positionPanel() {
        guard let screen = NSScreen.main ?? NSScreen.screens.first else { return }
        let f = screen.visibleFrame
        let size = HUDView.size
        panel.setFrameOrigin(NSPoint(x: (f.midX - size.width / 2).rounded(), y: (f.maxY - size.height - 6).rounded()))
    }

    /// Up: put the panel on screen (the pill grows out of the top inside it). Down: let it shrink away, then take the panel away.
    func showFeather(_ up: Bool) {
        hideWork?.cancel()
        hideWork = nil
        if up {
            if !panel.isVisible {
                positionPanel()
                panel.orderFrontRegardless()
                keepPillOnThisDesktop(recheck: false)
            }
            trackMouse(true)
            return
        }
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor in
                guard let self, !self.controller.visible else { return }
                self.panel.orderOut(nil)
                self.trackMouse(false)
            }
        }
        hideWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
    }

    /// Clicks reach the pill (tap to talk or cut in); everywhere else in the panel, and everywhere while
    /// it's working, they go to whatever is underneath.
    func trackMouse(_ on: Bool) {
        mouseTimer?.invalidate()
        mouseTimer = nil
        guard on else {
            panel.ignoresMouseEvents = true
            return
        }
        updateMouseThrough()
        mouseTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 15.0, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.updateMouseThrough() }
        }
    }

    func updateMouseThrough() {
        let f = panel.frame
        let s = PillMetrics.size
        let pill = NSRect(x: f.midX - s.width / 2, y: f.maxY - s.height, width: s.width, height: s.height)
        // While it works, clicks pass through (the pill sits where tabs and title bars are); tap it otherwise.
        let through = controller.state == .thinking || s == .zero || !pill.contains(NSEvent.mouseLocation)
        if panel.ignoresMouseEvents != through { panel.ignoresMouseEvents = through }
    }

    /// The menu bar icon: a small pill with three voice bars (template image, so it follows light/dark).
    nonisolated static func menuIcon() -> NSImage {
        let img = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
            NSColor.black.setStroke()
            NSColor.black.setFill()
            let pill = NSBezierPath(roundedRect: NSRect(x: 1.5, y: 5, width: 15, height: 8), xRadius: 4, yRadius: 4)
            pill.lineWidth = 1.2
            pill.stroke()
            for (i, h) in [CGFloat(2.6), 4.4, 2.6].enumerated() {
                let x = 6.3 + CGFloat(i) * 2.3
                NSBezierPath(roundedRect: NSRect(x: x, y: 9 - h / 2, width: 1.2, height: h), xRadius: 0.6, yRadius: 0.6).fill()
            }
            return true
        }
        img.isTemplate = true
        return img
    }

    func makeMenu() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.button?.image = AppDelegate.menuIcon()
        statusItem.button?.toolTip = controller.name
        let menu = NSMenu()
        let talk = NSMenuItem(title: "Talk to \(controller.name)  ⌥Space", action: #selector(talkNow), keyEquivalent: "")
        talkItem = talk
        menu.addItem(talk)
        menu.addItem(.separator())
        let wake = NSMenuItem(title: "Listen for “\(controller.name)” (wake word)", action: #selector(useWake), keyEquivalent: "")
        let push = NSMenuItem(title: "Push to talk only (⌥Space)", action: #selector(usePush), keyEquivalent: "")
        wakeItem = wake
        pushItem = push
        menu.addItem(wake)
        menu.addItem(push)
        let echo = NSMenuItem(title: "Echo cancellation (talk over it on speakers)", action: #selector(toggleEcho), keyEquivalent: "")
        echoItem = echo
        menu.addItem(echo)
        menu.addItem(.separator())
        let pin = NSMenuItem(title: "Keep \(controller.name) on screen", action: #selector(togglePinned), keyEquivalent: "")
        pinItem = pin
        menu.addItem(pin)
        let hudSummon = NSMenuItem(title: "HUD when I talk to \(controller.name)", action: #selector(toggleHudSummon), keyEquivalent: "")
        HudOverlay.shared.summonItem = hudSummon
        menu.addItem(hudSummon)
        let hudPin = NSMenuItem(title: "Keep the HUD up  ⌥⇧H", action: #selector(toggleHudPinned), keyEquivalent: "")
        HudOverlay.shared.pinItem = hudPin
        menu.addItem(hudPin)
        let flute = NSMenuItem(title: "Flute chimes", action: #selector(toggleFlute), keyEquivalent: "")
        fluteItem = flute
        menu.addItem(flute)
        let announce = NSMenuItem(title: "Announce background tasks", action: #selector(toggleAnnounce), keyEquivalent: "")
        announceItem = announce
        menu.addItem(announce)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "New topic", action: #selector(newTopic), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Board (or push the mouse to the right edge)", action: #selector(toggleDashboard), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Free up memory (stop dead tasks' leftovers)", action: #selector(freeMemory), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Open in the browser", action: #selector(openWeb), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Kai's desktop", action: #selector(showKaiDesktop), keyEquivalent: ""))
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Restart the engine", action: #selector(restartEngine), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Permissions…", action: #selector(openPermissions), keyEquivalent: ""))
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        for item in menu.items where item.action != #selector(NSApplication.terminate(_:)) { item.target = self }
        statusItem.menu = menu
        refreshChecks()
    }

    @objc func talkNow() { controller.toggle() }
    @objc func toggleDashboard() { DashboardPanel.shared.toggle() }
    @objc func showKaiDesktop() { KaiSpace.shared.show() }
    @objc func toggleEcho() {
        controller.echoCancellation.toggle()
        refreshChecks()
    }
    @objc func togglePinned() {
        controller.pinned.toggle()
        refreshChecks()
    }
    @objc func toggleHudSummon() { HudOverlay.shared.onSummon.toggle(); HudOverlay.shared.refreshChecks() }
    @objc func toggleHudPinned() { HudOverlay.shared.togglePinned() }
    @objc func toggleFlute() {
        controller.flute.toggle()
        refreshChecks()
    }
    @objc func toggleAnnounce() {
        controller.announceTasks.toggle()
        refreshChecks()
    }
    @objc func useWake() { controller.mode = .wake; refreshChecks() }
    @objc func usePush() { controller.mode = .push; refreshChecks() }
    func refreshChecks() {
        wakeItem?.state = controller.mode == .wake ? .on : .off
        pushItem?.state = controller.mode == .push ? .on : .off
        echoItem?.state = controller.echoCancellation ? .on : .off
        pinItem?.state = controller.pinned ? .on : .off
        fluteItem?.state = controller.flute ? .on : .off
        announceItem?.state = controller.announceTasks ? .on : .off
        HudOverlay.shared.refreshChecks()
    }
    @objc func newTopic() {
        controller.newTopic()
        controller.caption = "New topic."
        controller.restartIdleListening()
        controller.flash(2)
    }
    /// Stops what finished and crashed tasks left holding memory (the engine's reaper.ts), and says how much came back.
    @objc func freeMemory() {
        controller.caption = "Freeing memory…"
        controller.flash(3)
        guard let url = URL(string: serverBase + "/api/reap") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 60
        Task { @MainActor in
            var text = "Couldn't reach the engine."
            if let (d, _) = try? await URLSession.shared.data(for: req),
               let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
               let t = o["text"] as? String { text = t }
            self.controller.caption = text
            self.controller.flash(6)
        }
    }
    @objc func openWeb() { if let u = URL(string: serverBase + "/") { NSWorkspace.shared.open(u) } }
    @objc func restartEngine() {
        controller.caption = "Restarting the engine…"
        controller.flash(3)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = ["kickstart", "-k", "gui/\(getuid())/com.krishna.jarvis"]
        try? p.run()
    }
    /// Opens Privacy & Security at Accessibility (the one the hands need most); Screen Recording is in the same list.
    @objc func openPermissions() {
        Hands.requestPermissionsIfNeeded()
        if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") { NSWorkspace.shared.open(u) }
    }

    /// ⌥Space via Carbon — works without Accessibility permission.
    func registerHotKey() {
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, event, _ -> OSStatus in
            // Which key: 1 is ⌥Space (talk), 2 is ⌥⇧H (keep the HUD up).
            var hk = EventHotKeyID()
            GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &hk)
            let which = hk.id
            Task { @MainActor in
                if which == 2 { HudOverlay.shared.togglePinned() } else { (NSApp.delegate as? AppDelegate)?.controller.toggle() }
            }
            return noErr
        }, 1, &eventType, nil, nil)
        let id = EventHotKeyID(signature: OSType(0x4A525653), id: 1) // "JRVS"
        RegisterEventHotKey(UInt32(kVK_Space), UInt32(optionKey), id, GetApplicationEventTarget(), 0, &hotKeyRef)
        let hud = EventHotKeyID(signature: OSType(0x4A525653), id: 2)
        RegisterEventHotKey(UInt32(kVK_ANSI_H), UInt32(optionKey | shiftKey), hud, GetApplicationEventTarget(), 0, &hudHotKeyRef)
    }
}

@main
struct JarvisVoiceApp {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }
}
