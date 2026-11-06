// Speech-to-text sessions. On macOS 26 the voice uses SpeechAnalyzer with DictationTranscriber; older systems, or
// a run where the analyzer keeps failing, use SFSpeechRecognizer. Both take microphone buffers on the audio thread
// and report the running transcript.
//
// Why DictationTranscriber and not SpeechTranscriber (measured on this Mac, spoken test phrases, 4 voices):
//   • SpeechTranscriber ignores contextual strings entirely: identical output with and without them. His names
//     ("TruckDay", "Kanha", "Supabase") are the point of those strings. DictationTranscriber honours them.
//   • With contextual strings, DictationTranscriber heard the name as "Kai" as often as SpeechTranscriber did (14/24 each).
//   • It reports new words every 200-300 ms, against about 1 s for SpeechTranscriber.
//   • One session ran 8 minutes with no restart, where SFSpeechRecognizer has to be restarted about once a minute.
//   • With a SpeechDetector module, the speech daemon used about 1.4% CPU in silence, against 5-8% for the
//     SFSpeechRecognizer session it replaces.

import AVFoundation
import Speech

struct SpeechUpdate: Sendable {
    var text: String = ""          // the whole transcript of this session so far
    var ended = false              // the session is over (its last result)
    var finalized: String?         // the part that won't change any more, if the backend knows
    var error: NSError?
}

protocol VoiceRecognizerSession: AnyObject {
    var backend: String { get }
    /// Called on the audio thread.
    func append(_ buffer: AVAudioPCMBuffer)
    func cancel()
    /// Did the recognizer's own speech detector hear speech in the last `seconds`? nil when it can't say (no detector,
    /// or it hasn't reported yet this session). The app's level meter calls a fan, a game or a call through the wall
    /// "voice"; the recognizer knows better, and its word decides whether no new words means it went deaf.
    func heardSpeech(within seconds: TimeInterval) -> Bool?
}

extension VoiceRecognizerSession {
    func heardSpeech(within seconds: TimeInterval) -> Bool? { nil }
}

// MARK: - SFSpeechRecognizer

final class SFRecognizerSession: VoiceRecognizerSession, @unchecked Sendable {
    let backend = "sfspeech"
    private let request = SFSpeechAudioBufferRecognitionRequest()
    private var task: SFSpeechRecognitionTask?

    init(recognizer: SFSpeechRecognizer, strings: [String], update: @escaping @Sendable (SpeechUpdate) -> Void) {
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        request.contextualStrings = strings
        request.addsPunctuation = true
        if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }
        task = recognizer.recognitionTask(with: request) { result, error in
            if let error {
                update(SpeechUpdate(error: error as NSError))
            } else if let result {
                update(SpeechUpdate(text: result.bestTranscription.formattedString, ended: result.isFinal))
            }
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) { request.append(buffer) }

    func cancel() {
        task?.cancel()
        task = nil
        request.endAudio()
    }
}

// MARK: - SpeechAnalyzer

@available(macOS 26.0, *)
final class AnalyzerSession: VoiceRecognizerSession, @unchecked Sendable {
    let backend = "analyzer"
    private let input: AsyncStream<AnalyzerInput>
    private let feed: AsyncStream<AnalyzerInput>.Continuation
    private let target: AVAudioFormat
    private let lock = NSLock()
    private var cancelled = false
    private var converter: AVAudioConverter?
    private var converterFrom: AVAudioFormat?
    private var analyzer: SpeechAnalyzer?
    private var runner: Task<Void, Never>?
    private var reader: Task<Void, Never>?
    private var detectorReader: Task<Void, Never>?
    private var detectorReported = false
    private var speechAt = Date.distantPast

    private static var assetsChecked = false

    init?(strings: [String], farField: Bool, update: @escaping @Sendable (SpeechUpdate) -> Void) {
        // Both transcribers want this today; prepareToAnalyze fails loudly (and the app falls back) if that changes.
        guard let fmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true) else { return nil }
        target = fmt
        // Buffers appended from now on wait in the stream, so nothing he says while it starts up is lost. Bounded (about
        // two minutes of audio) in case the analyzer ever stops reading: a stuck session mustn't eat this Mac's memory.
        (input, feed) = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingNewest(2400))
        runner = Task { [weak self] in await self?.run(strings: strings, farField: farField, update: update) }
    }

    private func run(strings: [String], farField: Bool, update: @escaping @Sendable (SpeechUpdate) -> Void) async {
        let locale = Locale(identifier: "en-US")
        let transcriber = DictationTranscriber(locale: locale,
                                               contentHints: farField ? [.farField] : [],
                                               transcriptionOptions: [.punctuation],
                                               reportingOptions: [.volatileResults, .frequentFinalization],
                                               attributeOptions: [])
        // Lets the transcriber skip silence (a quarter of the CPU when nobody's talking). High sensitivity so it
        // doesn't clip a quiet, one-syllable name.
        let detector = SpeechDetector(detectionOptions: .init(sensitivityLevel: .high), reportResults: true)
        let modules: [any SpeechModule] = [transcriber, detector]
        do {
            try await AnalyzerSession.ensureAssets(modules, locale: locale)
            let a = SpeechAnalyzer(modules: modules, options: .init(priority: .userInitiated, modelRetention: .lingering))
            let context = AnalysisContext()
            context.contextualStrings[.general] = strings
            try await a.setContext(context)
            try await a.prepareToAnalyze(in: target)
            setAnalyzer(a)
            if isCancelled { await a.cancelAndFinishNow(); return }
            setDetectorReader(Task { [weak self] in
                do {
                    for try await r in detector.results { self?.noteDetector(speech: r.speechDetected) }
                } catch {}
            })
            setReader(Task {
                var finalized = ""
                var volatile = ""
                do {
                    for try await r in transcriber.results {
                        let s = String(r.text.characters)
                        if r.isFinal {
                            finalized += s
                            volatile = ""
                        } else {
                            volatile = s
                        }
                        update(SpeechUpdate(text: AnalyzerSession.tidy(finalized + volatile), finalized: AnalyzerSession.tidy(finalized)))
                    }
                    update(SpeechUpdate(text: AnalyzerSession.tidy(finalized + volatile), ended: true))
                } catch {
                    update(SpeechUpdate(error: error as NSError))
                }
            })
            try await a.start(inputSequence: input)
        } catch {
            if !isCancelled { update(SpeechUpdate(error: error as NSError)) }
        }
    }

    /// Make sure the on-device models are there (normally instant; the first time can take a moment).
    private static func ensureAssets(_ modules: [any SpeechModule], locale: Locale) async throws {
        if assetsChecked { return }
        if await AssetInventory.status(forModules: modules) != .installed {
            _ = try? await AssetInventory.reserve(locale: locale)
            if let request = try await AssetInventory.assetInstallationRequest(supporting: modules) {
                try await request.downloadAndInstall()
            }
        }
        assetsChecked = true
    }

    /// A finished segment and its stray final punctuation can double up ("today?? Why").
    static func tidy(_ s: String) -> String {
        guard s.contains("?") || s.contains(".") || s.contains("!") || s.contains(",") else { return s }
        return s.replacingOccurrences(of: #"([.?!,])\s*[.?!,]+"#, with: "$1", options: .regularExpression)
    }

    private var isCancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelled
    }

    private func setAnalyzer(_ a: SpeechAnalyzer) {
        lock.lock()
        analyzer = a
        lock.unlock()
    }

    private func setDetectorReader(_ t: Task<Void, Never>) {
        lock.lock()
        detectorReader = t
        let stop = cancelled
        lock.unlock()
        if stop { t.cancel() }
    }

    private func noteDetector(speech: Bool) {
        lock.lock()
        detectorReported = true
        if speech { speechAt = Date() }
        lock.unlock()
    }

    func heardSpeech(within seconds: TimeInterval) -> Bool? {
        lock.lock()
        defer { lock.unlock() }
        guard detectorReported else { return nil }
        return Date().timeIntervalSince(speechAt) <= seconds
    }

    private func setReader(_ t: Task<Void, Never>) {
        lock.lock()
        reader = t
        let stop = cancelled
        lock.unlock()
        if stop { t.cancel() }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        guard !isCancelled else { return }
        if buffer.format != converterFrom {
            converter = AVAudioConverter(from: buffer.format, to: target)
            converterFrom = buffer.format
        }
        guard let converter else { return }
        let ratio = target.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio + 32)
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, outStatus in
            if supplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            outStatus.pointee = .haveData
            return buffer
        }
        guard status != .error, error == nil, out.frameLength > 0 else { return }
        feed.yield(AnalyzerInput(buffer: out))
    }

    func cancel() {
        lock.lock()
        if cancelled {
            lock.unlock()
            return
        }
        cancelled = true
        let a = analyzer
        let r = reader
        let d = detectorReader
        lock.unlock()
        feed.finish()
        r?.cancel()
        d?.cancel()
        if let a { Task.detached { await a.cancelAndFinishNow() } }
    }
}
