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
//
// Built by mac/install.sh into ~/Applications/<Name>.app. Talks only to the local engine.

import AVFoundation
import Carbon
import Cocoa
import Combine
import CoreAudio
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
final class Controller: NSObject, ObservableObject {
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
    @Published var level: Float = 0      // microphone
    @Published var outLevel: Float = 0   // what it's saying
    @Published var name: String = defaults.string(forKey: "assistantName") ?? "Kairo"
    @Published var mode: ListenMode = ListenMode(rawValue: defaults.string(forKey: "mode") ?? "wake") ?? .wake {
        didSet { defaults.set(mode.rawValue, forKey: "mode"); restartIdleListening() }
    }
    /// Play its voice through Apple's voice processing on speakers, so it can hear him over itself.
    @Published var echoCancellation: Bool = defaults.object(forKey: "echoCancellation") as? Bool ?? true {
        didSet { defaults.set(echoCancellation, forKey: "echoCancellation"); duplexFailed = false }
    }
    private(set) var address: String = defaults.string(forKey: "address") ?? "sir"
    private var wakeRegex: NSRegularExpression?
    /// His names for things (projects, people, companies), so the recognizer hears "Kanha", not "Connor".
    private var vocabulary: [String] = defaults.stringArray(forKey: "vocabulary") ?? []
    /// Seconds of real silence that mean he's finished talking (JARVIS_VOICE_PAUSE in jarvis.env; 1.8 by default).
    var pause: TimeInterval = defaults.object(forKey: "voicePause") as? Double ?? 1.8

    private let engine = AVAudioEngine()
    private let duplex = Duplex()
    private var duplexFailed = false     // voice processing didn't work on this Mac (this run): plain mic instead
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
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
    private var wakeMatchIndex = 0       // which mention of the name started this command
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
    private var recentLevels: [Float] = []   // the last few seconds of microphone level (the room's noise floor)
    private var lastVoiceAt = Date.distantPast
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
        duplex.mic.onLevel = { [weak self] lvl in Task { @MainActor in self?.hear(min(lvl * 8, 1)) } }
        let saved = defaults.stringArray(forKey: "wakeWords") ?? []
        setWakeWords(saved.isEmpty ? Controller.defaultWakeWords(name) : saved)
    }

    var sir: String { address.isEmpty ? "" : ", \(address)" }
    /// "Sir" (capitalised, for the start of a sentence).
    var Address: String { address.isEmpty ? "" : address.prefix(1).uppercased() + String(address.dropFirst()) }
    /// He is in the middle of saying something (a command, an interruption): don't talk over it or stop listening.
    private var userTalking: Bool { capturing || interrupting || continuing }

    /// A microphone level (0…1): note when it's his voice rather than the room.
    private func hear(_ lvl: Float) {
        level = lvl
        recentLevels.append(lvl)
        if recentLevels.count > 80 { recentLevels.removeFirst(recentLevels.count - 80) }
        let floor = recentLevels.count >= 20 ? recentLevels.sorted()[recentLevels.count / 5] : Float(0.03)
        if lvl > max(Float(0.06), floor * 2.5 + 0.02) { lastVoiceAt = Date() }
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
                    self.permissionsOK = (status == .authorized) && micOK
                    if !self.permissionsOK {
                        self.caption = "Allow Microphone and Speech Recognition for \(self.name) in System Settings → Privacy & Security."
                        self.state = .offline
                        self.flash(12)
                        return
                    }
                    self.restartIdleListening()
                    self.pollServer()
                    self.pollNotices()
                }
            }
        }
    }

    private func pollServer() {
        Task { [weak self] in
            while true {
                guard let self else { return }
                let up = await self.refreshStatus()
                if !up, self.state == .idle || self.state == .listening, !self.inTurn, !self.userTalking {
                    self.state = .offline
                    self.caption = "Engine offline. In Terminal: jarvis restart"
                    self.stopRecognition()
                } else if up, self.state == .offline {
                    self.state = .idle
                    self.restartIdleListening()
                }
                try? await Task.sleep(nanoseconds: 15_000_000_000)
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
        stopRecognition()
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
        stopRecognition()
        cutIn = false
        capturing = true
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

    /// Echo cancellation is worth it only when its voice comes out of speakers the mic can hear.
    private var wantsDuplex: Bool { echoCancellation && !duplexFailed && Controller.outputRoute() == .speakers }

    /// While it works and while it talks, keep listening for him ("<name>, …", "stop", "wait").
    private func startBargeIn() {
        guard permissionsOK, mode == .wake, state == .thinking || state == .speaking, !userTalking, !asking else { return }
        if bargeIn, task != nil { return } // already listening
        restartBargeIn()
    }

    /// (Re)start the barge-in recognizer, keeping the echo-cancelled audio running if it is.
    private func restartBargeIn() {
        let keepDuplex = duplex.isRunning
        stopRecognition(keepDuplex: keepDuplex)
        capturing = false
        pushToTalk = false
        bargeIn = true
        spokenLog = nowSpeaking
        quietWords = 0
        if keepDuplex || (wantsDuplex && duplex.start()) {
            startRecognition(source: .duplex)
            if !keepDuplex { watchDuplex() }
        } else {
            if wantsDuplex { duplexFailed = true }
            startRecognition(source: .main)
        }
    }

    /// If voice processing started but no microphone audio arrives, give up on it for this run.
    private func watchDuplex() {
        let run = duplex.runs
        let before = duplex.mic.buffers
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard let self, self.duplex.runs == run, self.duplex.isRunning, self.duplex.mic.buffers == before else { return }
            NSLog("Echo cancellation: no microphone audio; using the plain microphone instead.")
            self.duplexFailed = true
            self.duplex.stop()
            if self.bargeIn, !self.interrupting { self.restartBargeIn() }
        }
    }

    private enum MicSource { case main, duplex }

    private func startRecognition(source: MicSource = .main, keepTranscript: Bool = false) {
        if !keepTranscript {
            committedText = ""
            lastRaw = ""
        }
        guard let recognizer, recognizer.isAvailable else {
            caption = "Speech recognition is not available right now."
            return
        }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        req.taskHint = .dictation
        req.contextualStrings = Array(([name, "Hey \(name)", "\(name) stop", "stop", "wait"] + vocabulary).prefix(100))
        if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        request = req

        switch source {
        case .duplex:
            duplex.mic.request = req
        case .main:
            duplex.stop() // one microphone user at a time
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            input.removeTap(onBus: 0)
            input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, _ in
                req.append(buffer)
                let lvl = Controller.rms(buffer)
                Task { @MainActor in self?.hear(min(lvl * 8, 1)) }
            }
            engine.prepare()
            do {
                try engine.start()
            } catch {
                caption = "Microphone error: \(error.localizedDescription)"
                return
            }
        }
        generation += 1
        let gen = generation
        task = recognizer.recognitionTask(with: req) { [weak self] result, error in
            Task { @MainActor in
                guard let self, self.generation == gen else { return }
                self.handle(result: result, error: error)
            }
        }
        // Apple ends a recognition session after about a minute; restart quietly while waiting.
        restartTimer?.invalidate()
        restartTimer = Timer.scheduledTimer(withTimeInterval: 50, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == gen else { return }
                if self.interrupting {
                    self.finishInterrupt()
                } else if self.bargeIn {
                    self.restartBargeIn()
                } else if self.state == .listening, !self.capturing {
                    self.restartIdleListening()
                }
            }
        }
    }

    private func stopRecognition(keepDuplex: Bool = false, keepTimer: Bool = false) {
        generation += 1
        if !keepTimer { silenceTimer?.invalidate() }
        restartTimer?.invalidate()
        task?.cancel()
        task = nil
        request?.endAudio()
        request = nil
        duplex.mic.request = nil
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
        if !keepDuplex { duplex.stop() }
        level = 0
    }

    private func handle(result: SFSpeechRecognitionResult?, error: Error?) {
        if error != nil {
            // "No speech detected", session ended, or cancelled. Restart if we're supposed to be listening.
            if continuing {
                // The recognizer gave up on a pause while he's still going: keep taking it down.
                let gen = generation
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 300_000_000)
                    guard let self, self.generation == gen, self.continuing else { return }
                    self.continueListening()
                    if !(self.silenceTimer?.isValid ?? false) { self.armEndpoint(final: false) { [weak self] in self?.finishContinuation() } }
                }
            } else if interrupting {
                finishInterrupt()
            } else if bargeIn {
                let gen = generation
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 400_000_000)
                    guard let self, self.generation == gen, self.bargeIn, !self.interrupting else { return }
                    self.restartBargeIn()
                }
            } else if state == .listening, task != nil {
                let wasPush = capturing && pushToTalk
                let wasCapturing = capturing && !pushToTalk && confirmHandler == nil
                let gen = generation
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 400_000_000)
                    guard let self, self.state == .listening else { return }
                    if wasPush {
                        self.finishCapture()
                    } else if wasCapturing, self.capturing, self.generation == gen {
                        // After "<name>, …" the recognizer gave up on a pause: he may not be done, keep listening.
                        self.continueListening()
                        if !(self.silenceTimer?.isValid ?? false) { self.armEndpoint(final: false) { [weak self] in self?.finishCapture() } }
                    } else if !self.capturing {
                        self.restartIdleListening()
                    }
                }
            }
            return
        }
        guard let result else { return }
        let raw = result.bestTranscription.formattedString
        // The recognizer sometimes starts its transcript over after a pause: keep what came before.
        if Controller.startedOver(from: lastRaw, to: raw) { committedText = Controller.joined(committedText, lastRaw) }
        lastRaw = raw
        let text = Controller.joined(committedText, raw)

        if bargeIn {
            handleBargeIn(text, isFinal: result.isFinal)
            return
        }

        if !capturing {
            let ms = wakeMatches(in: text)
            if let r = ms.last {
                capturing = true
                wakeMatchIndex = ms.count - 1
                commandText = Controller.after(r, in: text)
                caption = commandText.isEmpty ? "Yes\(sir)?" : commandText
                chime(.call)
                warmEngine()
            } else if result.isFinal, state == .listening {
                restartIdleListening() // the session ended without the name: keep listening
                return
            }
        } else {
            let ms = pushToTalk ? [] : wakeMatches(in: text)
            if !ms.isEmpty {
                commandText = Controller.after(ms[min(wakeMatchIndex, ms.count - 1)], in: text)
            } else {
                commandText = text.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            caption = commandText.isEmpty ? "Listening…" : commandText
        }

        if capturing {
            if result.isFinal, confirmHandler == nil {
                // The recognizer closed its session after a pause. That isn't him being done: keep listening,
                // and let the silence decide.
                continueListening()
                armEndpoint(final: false) { [weak self] in self?.finishCapture() }
            } else {
                armEndpoint(final: result.isFinal) { [weak self] in self?.finishCapture() }
            }
        }
    }

    /// Start a new recognizer session without losing what he has said so far (or the endpoint timer).
    private func continueListening() {
        committedText = Controller.joined(committedText, lastRaw)
        lastRaw = ""
        let duplexOn = duplex.isRunning
        stopRecognition(keepDuplex: duplexOn, keepTimer: true)
        startRecognition(source: duplexOn ? .duplex : .main, keepTranscript: true)
    }

    /// End his turn after a short pause: shorter when the sentence sounds finished, longer after "and", "the", "um"…
    private func armEndpoint(final: Bool, holding: Bool = false, _ done: @escaping () -> Void) {
        silenceTimer?.invalidate()
        if final { done(); return }
        let wait = confirmHandler != nil ? 0.9 : Controller.endpointDelay(commandText, holding: holding, pause: pause)
        waitForSilence(wait, deadline: Date().addingTimeInterval(wait + 10), done)
    }

    /// Finish after `need` seconds of real silence. While the microphone still hears him (a long word, "uhh…",
    /// a breath before the next part) the clock keeps resetting, up to a hard limit for noisy rooms.
    private func waitForSilence(_ need: TimeInterval, after delay: TimeInterval? = nil, deadline: Date, _ done: @escaping () -> Void) {
        silenceTimer = Timer.scheduledTimer(withTimeInterval: delay ?? need, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                let quiet = Date().timeIntervalSince(self.lastVoiceAt)
                if quiet < need * 0.75, Date() < deadline {
                    self.waitForSilence(need, after: max(0.25, need - quiet), deadline: deadline, done)
                } else {
                    done()
                }
            }
        }
    }

    /// Words a sentence doesn't end on: he's mid-thought ("add milk and…", "move it to the…", "um…").
    static let continuers: Set<String> = [
        "and", "or", "but", "to", "the", "a", "an", "of", "for", "with", "from", "by", "about", "into", "at",
        "my", "your", "his", "her", "their", "our", "is", "are", "was", "be", "um", "uh", "er", "erm", "hmm",
        "if", "when", "because", "i", "what", "what's", "how", "who", "where", "which", "can", "could", "would",
        "will", "should", "some", "any", "also",
    ]
    /// Verbs that need an object, when he has only got as far as the verb ("open…", "can you remind…").
    static let openVerbs: Set<String> = [
        "open", "play", "set", "send", "text", "call", "email", "tell", "remind", "search", "find", "show", "turn",
        "make", "create", "add", "put", "move", "check", "write", "read", "start", "close", "book", "schedule",
    ]
    static let verbLeads: Set<String> = ["you", "to", "please", "and", "then", "i", "me", "let's", "lets", "can", "could", "would", "will", "just"]

    /// How long a pause means he's done: `pause` (1.4 s unless he set JARVIS_VOICE_PAUSE), and at least 2 s while he's
    /// mid-thought ("and…", "um…", just the name) or 5 s after "wait".
    static func endpointDelay(_ text: String, holding: Bool = false, pause: TimeInterval = 1.4) -> TimeInterval {
        let words = text.lowercased().replacingOccurrences(of: "’", with: "'")
            .components(separatedBy: CharacterSet.letters.union(CharacterSet(charactersIn: "'")).inverted)
            .filter { !$0.isEmpty }
        let midThought = max(3.0, pause + 1.2)
        guard let last = words.last else { return holding ? max(5.0, pause) : max(4.0, pause + 2) } // only the name so far: he's gathering his thoughts
        if continuers.contains(last) { return midThought }
        if openVerbs.contains(last), words.count == 1 || verbLeads.contains(words[words.count - 2]) { return midThought }
        return pause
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
        // His name, more times than it said its own name: hush and listen, whatever it was doing.
        let names = wakeMatches(in: text)
        if names.count > wakeMatches(in: spokenLog).count {
            beginInterruption(Anchor(phrase: nil, index: names.count - 1), text: text)
        } else if state == .speaking, let p = Controller.newPhrase(holdPhrases, heard: heard, said: said) {
            // "wait" / "hold on" while it talks: stop and listen, no name needed.
            beginInterruption(Anchor(phrase: p, index: Controller.matches(of: p, in: text).count - 1), text: text)
        } else if state == .speaking, Controller.newPhrase(stopPhrases, heard: heard, said: said) != nil {
            // "stop" while it talks: quiet now; if it's still working on something, stop that too.
            if inTurn, streaming { cancelCurrent() } else { stopSpeaking() }
        } else {
            // He's talking, no name needed. Right after it decided he was done, that means he wasn't: take down
            // the rest and do the whole thing. While it's answering, it means he's cutting in: stop and listen.
            let fresh = Controller.freshWordCount(heard: text, said: spokenLog)
            if fresh == 0 { quietWords = Controller.spaceWords(text).count }
            let talking = state == .speaking || speechLoop != nil
            let echoSafe = !talking || duplex.isRunning || Controller.outputRoute() != .speakers
            let window = inContinuationWindow
            if echoSafe, fresh >= (talking ? 4 : 2), voiceWithin(1.5), window || talking {
                beginContinuation(text, merge: window)
            } else if isFinal {
                restartBargeIn()
            }
        }
    }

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
    private func submit(_ cmd: String) {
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

    /// How many times a phrase occurs as whole words in normalized text.
    static func count(_ phrase: String, in normalizedText: String) -> Int {
        let t = " " + normalizedText + " "
        let p = " " + phrase + " "
        var n = 0
        var from = t.startIndex
        while let r = t.range(of: p, range: from..<t.endIndex) {
            n += 1
            from = t.index(before: r.upperBound)
        }
        return n
    }

    /// The first phrase he said more often than its own voice did (so it isn't just the echo of its own words).
    static func newPhrase(_ phrases: [String], heard: String, said: String) -> String? {
        phrases.first { count($0, in: heard) > count($0, in: said) }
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

    nonisolated static func rms(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let data = buffer.floatChannelData?[0] else { return 0 }
        let n = Int(buffer.frameLength)
        guard n > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<n { sum += data[i] * data[i] }
        return sqrt(sum / Float(n))
    }

    // MARK: where the sound goes

    enum Route { case speakers, headphones }

    /// Headphones (wired or Bluetooth) can't be heard by the mic, so there's no echo to cancel.
    static func outputRoute() -> Route {
        var device = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                                              mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &device) == 0,
              device != 0 else { return .speakers }
        var transport = UInt32(0)
        size = UInt32(MemoryLayout<UInt32>.size)
        addr.mSelector = kAudioDevicePropertyTransportType
        guard AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &transport) == 0 else { return .speakers }
        if transport == UInt32(kAudioDeviceTransportTypeBluetooth) || transport == UInt32(kAudioDeviceTransportTypeBluetoothLE) {
            return .headphones
        }
        if transport == UInt32(kAudioDeviceTransportTypeBuiltIn) {
            var source = UInt32(0)
            size = UInt32(MemoryLayout<UInt32>.size)
            var src = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDataSource,
                                                 mScope: kAudioDevicePropertyScopeOutput,
                                                 mElement: kAudioObjectPropertyElementMain)
            if AudioObjectGetPropertyData(device, &src, 0, nil, &size, &source) == 0, source == Controller.fourCC("hdpn") {
                return .headphones
            }
        }
        return .speakers
    }

    static func fourCC(_ s: String) -> UInt32 {
        s.utf8.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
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

    /// Start voice processing. Returns false, leaving nothing running, if this Mac or device won't do it.
    func start() -> Bool {
        if isRunning { return true }
        stop()
        let e = AVAudioEngine()
        do {
            try e.inputNode.setVoiceProcessingEnabled(true)
        } catch {
            NSLog("Echo cancellation unavailable: %@", error.localizedDescription)
            return false
        }
        if #available(macOS 14.0, *) {
            // Don't turn his music down more than needed while it listens.
            e.inputNode.voiceProcessingOtherAudioDuckingConfiguration =
                AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
        }
        guard let fmt = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1) else {
            try? e.inputNode.setVoiceProcessingEnabled(false)
            return false
        }
        let p = AVAudioPlayerNode()
        e.attach(p)
        e.connect(p, to: e.mainMixerNode, format: fmt)
        let input = e.inputNode.outputFormat(forBus: 0)
        guard input.sampleRate > 0, input.channelCount > 0 else {
            try? e.inputNode.setVoiceProcessingEnabled(false)
            return false
        }
        let tap = mic
        e.inputNode.installTap(onBus: 0, bufferSize: 2048, format: nil) { buffer, _ in tap.feed(buffer) }
        e.prepare()
        do {
            try e.start()
        } catch {
            NSLog("Echo cancellation didn't start: %@", error.localizedDescription)
            e.inputNode.removeTap(onBus: 0)
            try? e.inputNode.setVoiceProcessingEnabled(false)
            return false
        }
        engine = e
        player = p
        format = fmt
        runs += 1
        return true
    }

    func stop() {
        current?.fire()
        current = nil
        mic.request = nil
        guard let e = engine else { return }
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

/// Hands microphone audio to whichever speech request is listening. Called on the audio thread.
final class MicTap: @unchecked Sendable {
    private let lock = NSLock()
    private var _request: SFSpeechAudioBufferRecognitionRequest?
    private var _buffers = 0
    var onLevel: ((Float) -> Void)?

    var request: SFSpeechAudioBufferRecognitionRequest? {
        get { lock.lock(); defer { lock.unlock() }; return _request }
        set { lock.lock(); _request = newValue; lock.unlock() }
    }

    /// How many buffers have arrived (to notice a microphone that never delivers).
    var buffers: Int { lock.lock(); defer { lock.unlock() }; return _buffers }

    func feed(_ buffer: AVAudioPCMBuffer) {
        let mono = MicTap.firstChannel(buffer)
        lock.lock()
        let r = _request
        _buffers += 1
        lock.unlock()
        r?.append(mono)
        onLevel?(Controller.rms(mono))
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

/// What the panel shows: the feather, rising from its quill when called, and the words beside it.
struct HUDView: View {
    @ObservedObject var c: Controller

    static let size = CGSize(width: 420, height: 192)
    /// The part of the panel the feather occupies (from the left); clicks elsewhere go to the app underneath.
    static let featherWidth: CGFloat = 100

    var body: some View {
        let up = c.visible
        ZStack(alignment: .topLeading) {
            FeatherView(state: c.state, input: Double(c.state == .speaking ? c.outLevel : c.level), live: up)
                .frame(width: 96, height: 176)
                .shadow(color: Color.black.opacity(0.35), radius: 3, x: 0, y: 1.5)
                .contentShape(Rectangle())
                .onTapGesture { c.toggle() }
                .scaleEffect(up ? 1 : 0.2, anchor: .bottom)
                .rotationEffect(.degrees(up ? 0 : -30), anchor: .bottom)
                .opacity(up ? 1 : 0)
                .animation(up ? Animation.spring(response: 0.46, dampingFraction: 0.58) : Animation.easeIn(duration: 0.25), value: up)
                .offset(x: 0, y: 8)
            if c.summoned, !c.caption.isEmpty {
                CaptionPill(text: c.caption, glow: Palette.glow(c.state))
                    .frame(width: 300, alignment: .leading)
                    .offset(x: 92, y: 36)
                    .transition(.opacity)
            }
        }
        .frame(width: HUDView.size.width, height: HUDView.size.height, alignment: .topLeading)
        .animation(.easeOut(duration: 0.2), value: c.summoned)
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
        control.start()
        controller.start()
        // After the microphone/speech prompts, ask for the two permissions the hands need.
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { Hands.requestPermissionsIfNeeded() }
    }

    func makePanel() {
        let size = HUDView.size
        panel = FloatingPanel(contentRect: NSRect(origin: .zero, size: size),
                              styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
                              backing: .buffered, defer: false)
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false // the feather draws its own glow
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = true
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.sharingType = .none // keep it out of its own screenshots
        let host = NSHostingView(rootView: HUDView(c: controller))
        host.frame = NSRect(origin: .zero, size: size)
        panel.contentView = host
        if let screen = NSScreen.main {
            // By default the feather rises from the middle of the bottom of the screen; drag it anywhere.
            let f = screen.visibleFrame
            var origin = NSPoint(x: f.midX - HUDView.featherWidth / 2, y: f.minY + 2)
            if let x = defaults.object(forKey: "featherX") as? Double, let y = defaults.object(forKey: "featherY") as? Double,
               f.insetBy(dx: -60, dy: -60).contains(NSPoint(x: x, y: y)) {
                origin = NSPoint(x: x, y: y)
            }
            panel.setFrameOrigin(origin)
        }
        if controller.visible { showFeather(true) }
        NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: panel, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                defaults.set(Double(self.panel.frame.origin.x), forKey: "featherX")
                defaults.set(Double(self.panel.frame.origin.y), forKey: "featherY")
            }
        }
    }

    /// Up: put the panel on screen (the feather springs up inside it). Down: let it sink, then take the panel away.
    func showFeather(_ up: Bool) {
        hideWork?.cancel()
        hideWork = nil
        if up {
            if !panel.isVisible { panel.orderFrontRegardless() }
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

    /// Clicks reach the feather (tap to talk or cut in, drag to move it); everywhere else in the panel,
    /// and everywhere while it's working, they go to whatever is underneath.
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
        let feather = NSRect(x: f.minX, y: f.minY, width: HUDView.featherWidth, height: f.height)
        let through = controller.state == .thinking || !feather.contains(NSEvent.mouseLocation)
        if panel.ignoresMouseEvents != through { panel.ignoresMouseEvents = through }
    }

    /// A peacock feather for the menu bar: a quill, a few barbs and the eye (template image, so it follows light/dark).
    nonisolated static func menuIcon() -> NSImage {
        let img = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
            NSColor.black.setStroke()
            NSColor.black.setFill()
            let p0 = NSPoint(x: 3.6, y: 0.9), p1 = NSPoint(x: 5.6, y: 4.6), p2 = NSPoint(x: 8.4, y: 8.6), p3 = NSPoint(x: 11.2, y: 11.6)
            func bez(_ t: CGFloat) -> NSPoint {
                let m = 1 - t
                let a = m * m * m, b = 3 * m * m * t, c = 3 * m * t * t, d = t * t * t
                return NSPoint(x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y)
            }
            let shaft = NSBezierPath()
            shaft.move(to: p0)
            shaft.curve(to: p3, controlPoint1: p1, controlPoint2: p2)
            shaft.lineWidth = 1.15
            shaft.lineCapStyle = .round
            shaft.stroke()
            // Barbs angled toward the tip, longer near the eye.
            for (t, len) in [(CGFloat(0.34), CGFloat(2.1)), (0.47, 2.6), (0.6, 2.9)] {
                let a = bez(t), b = bez(t + 0.02)
                var ux = b.x - a.x, uy = b.y - a.y
                let l = (ux * ux + uy * uy).squareRoot()
                ux /= l
                uy /= l
                for side in [CGFloat(1), CGFloat(-1)] {
                    let dx = ux * 0.74 - uy * 0.67 * side, dy = uy * 0.74 + ux * 0.67 * side
                    let q = NSPoint(x: a.x + dx * len * 0.55, y: a.y + dy * len * 0.55)
                    let e = NSPoint(x: a.x + dx * len + ux * 0.5, y: a.y + dy * len + uy * 0.5)
                    let barb = NSBezierPath()
                    barb.move(to: a)
                    // The quadratic curve through q, written as a cubic.
                    barb.curve(to: e,
                               controlPoint1: NSPoint(x: a.x + (q.x - a.x) * 2 / 3, y: a.y + (q.y - a.y) * 2 / 3),
                               controlPoint2: NSPoint(x: e.x + (q.x - e.x) * 2 / 3, y: e.y + (q.y - e.y) * 2 / 3))
                    barb.lineWidth = 0.8
                    barb.lineCapStyle = .round
                    barb.stroke()
                }
            }
            // The vane (a teardrop leaning along the quill) and the eye: a ring and a dot.
            // Rotate the vane 0.68 rad clockwise about its own center, then move it into place.
            let cs = cos(CGFloat(-0.68)), sn = sin(CGFloat(-0.68))
            let tr = AffineTransform(m11: cs, m12: sn, m21: -sn, m22: cs, tX: 11.6, tY: 11.9)
            let vane = NSBezierPath()
            vane.move(to: NSPoint(x: 0, y: -5.0))
            vane.curve(to: NSPoint(x: 3.3, y: 1.6), controlPoint1: NSPoint(x: 2.6, y: -3.6), controlPoint2: NSPoint(x: 3.5, y: -0.6))
            vane.curve(to: NSPoint(x: 0, y: 5.4), controlPoint1: NSPoint(x: 3.1, y: 3.9), controlPoint2: NSPoint(x: 1.6, y: 5.3))
            vane.curve(to: NSPoint(x: -3.3, y: 1.6), controlPoint1: NSPoint(x: -1.6, y: 5.3), controlPoint2: NSPoint(x: -3.1, y: 3.9))
            vane.curve(to: NSPoint(x: 0, y: -5.0), controlPoint1: NSPoint(x: -3.5, y: -0.6), controlPoint2: NSPoint(x: -2.6, y: -3.6))
            vane.close()
            vane.transform(using: tr)
            vane.lineWidth = 1.0
            vane.lineJoinStyle = .round
            vane.stroke()
            let eye = NSBezierPath(ovalIn: NSRect(x: -1.95, y: 1.3 - 2.25, width: 3.9, height: 4.5))
            eye.append(NSBezierPath(ovalIn: NSRect(x: -0.95, y: 1.15 - 1.15, width: 1.9, height: 2.3)))
            eye.windingRule = .evenOdd
            eye.transform(using: tr)
            eye.fill()
            let dot = NSBezierPath(ovalIn: NSRect(x: -0.55, y: 1.0 - 0.65, width: 1.1, height: 1.3))
            dot.transform(using: tr)
            dot.fill()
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
        let pin = NSMenuItem(title: "Keep the feather on screen", action: #selector(togglePinned), keyEquivalent: "")
        pinItem = pin
        menu.addItem(pin)
        let flute = NSMenuItem(title: "Flute chimes", action: #selector(toggleFlute), keyEquivalent: "")
        fluteItem = flute
        menu.addItem(flute)
        let announce = NSMenuItem(title: "Announce background tasks", action: #selector(toggleAnnounce), keyEquivalent: "")
        announceItem = announce
        menu.addItem(announce)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "New topic", action: #selector(newTopic), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Open in the browser", action: #selector(openWeb), keyEquivalent: ""))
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
    @objc func toggleEcho() {
        controller.echoCancellation.toggle()
        refreshChecks()
    }
    @objc func togglePinned() {
        controller.pinned.toggle()
        refreshChecks()
    }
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
    }
    @objc func newTopic() {
        controller.newTopic()
        controller.caption = "New topic."
        controller.restartIdleListening()
        controller.flash(2)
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
        InstallEventHandler(GetApplicationEventTarget(), { _, _, _ -> OSStatus in
            Task { @MainActor in (NSApp.delegate as? AppDelegate)?.controller.toggle() }
            return noErr
        }, 1, &eventType, nil, nil)
        let id = EventHotKeyID(signature: OSType(0x4A525653), id: 1) // "JRVS"
        RegisterEventHotKey(UInt32(kVK_Space), UInt32(optionKey), id, GetApplicationEventTarget(), 0, &hotKeyRef)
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
