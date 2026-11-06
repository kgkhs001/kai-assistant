// Voice telemetry: what the microphone pipeline heard and decided, so a bad day can be diagnosed afterwards.
//
// File:     ~/.jarvis/logs/voice-events.jsonl (or $JARVIS_HOME/logs/...). One JSON object per line.
// Rotation: at about 2 MB the file moves to voice-events.jsonl.1 (one old generation is kept).
// Fields:   every line has "ts" (ISO 8601 with milliseconds) and "type". Extra fields depend on the type.
//
// The event names and field names below are a stable contract: an automated self-repair loop reads this
// file. Add new names freely; don't rename or repurpose existing ones.
//
//   app_start            pid                               The app launched.
//   wake_accepted        transcript, matched, tier, command, backend
//                                                          tier: exact | lead | lead_mid | alias | lone_alias | tail
//   wake_rejected        transcript, reason, candidate, words, backend
//                                                          reason: mid_phrase | third_person | alias_not_directive |
//                                                          alias_strict | alias_no_voice | no_candidate. For
//                                                          no_candidate, transcript is only the first 4 words and
//                                                          words is the phrase length (it's room talk, not meant for him).
//   wake_abandoned       matched_after_s                   He said the name, then nothing. Two in 2 minutes tighten
//                                                          the soundalike rules for 5 minutes.
//   endpoint             reason, need_s, since_voice_s, since_growth_s, words, mode
//                                                          reason: silence | noise_cap | recognizer_final.
//                                                          mode: wake | push | confirm | interrupt | continue
//   recognizer_restart   reason, backend, streak?          A new recognizer session. reason: session_limit | session_end |
//                                                          error | route_change | system_wake | watchdog_no_audio |
//                                                          watchdog_no_session | watchdog_stalled | watchdog_idle |
//                                                          recognizer_available | mic_start_failed
//   recognizer_session   backend                           A recognizer session started: analyzer | sfspeech.
//   recognizer_error     backend, domain, code, message, benign, state
//   recognizer_unavailable  backend                        The recognizer can't run right now; recovery is scheduled.
//   backend_fallback     from, to, reason                  SpeechAnalyzer kept failing, so SFSpeechRecognizer takes over for 30 min.
//   engine_start         source, device, sample_rate, channels, policy
//                                                          source: main | duplex. The microphone engine came up.
//   engine_error         stage, code, message              stage: no_input_device | invalid_format | start
//   watchdog             reason, action, backoff_s, streak?, benign?, recognizer_heard_speech?
//                                                          The watchdog found the pipeline unhealthy and acted. A stall
//                                                          repeated with no word since the last new session is benign:
//                                                          the sound wasn't words, the recognizer is fine. So is one where
//                                                          the recognizer's own detector heard no speech (false).
//   audio_route_change   trigger, input, output, input_transport, output_transport, input_rate, changed
//   echo_cancel_state    state, reason, attempt, code, message, input, output, input_format
//                                                          state: on | off | skipped | failed
//   barge_in             kind, transcript, echo_safe, duplex, state
//                                                          kind: name | hold | stop | continuation | duck
//   barge_in_rejected    reason, transcript, phrase        A stop word heard while its own voice could explain it.
//   vocab_corrected      from, to                          "truck day" -> "TruckDay" before the engine saw it.
//   vad_stats            floor_db, speech_ratio, device    Every 5 minutes while listening.
//   system_sleep / system_wake / session_inactive / session_active
//   hands_listener       state, port, error, holder        state: ready | failed. holder: what owned the port (lsof).
//   instance_evicted     pid                               An older copy of the app was asked to quit at launch.
//   audio_control        action, target, ok, error         A Hands audio or Bluetooth action ran.
//   pill_rebuilt                                           The pill had dropped off this desktop, so it got a new window.

import Foundation

enum VoiceEvents {
    private static let queue = DispatchQueue(label: "jarvis.voice.events", qos: .utility)
    private static let limit: UInt64 = 2_000_000
    private static var handle: FileHandle?
    private static var written: UInt64 = 0
    private static let stamp: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    static var path: String {
        let env = ProcessInfo.processInfo.environment["JARVIS_HOME"] ?? ""
        return (env.isEmpty ? NSHomeDirectory() + "/.jarvis" : env) + "/logs/voice-events.jsonl"
    }

    /// Record one event. Never blocks the caller and never throws: telemetry can't be why the voice breaks.
    static func log(_ type: String, _ fields: [String: Any] = [:]) {
        let now = Date()
        queue.async {
            var line = fields.mapValues(clean)
            line["ts"] = stamp.string(from: now)
            line["type"] = type
            guard JSONSerialization.isValidJSONObject(line),
                  var data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]) else { return }
            data.append(0x0A)
            write(data)
        }
    }

    /// Anything JSON can't hold (NaN, a Date, an error) becomes something it can.
    private static func clean(_ v: Any) -> Any {
        switch v {
        case let d as Double: return d.isFinite ? (d * 1000).rounded() / 1000 : NSNull()
        case let f as Float: return f.isFinite ? (Double(f) * 100).rounded() / 100 : NSNull()
        case is String, is Int, is Bool, is NSNull: return v
        case let u as UInt32: return Int(u)
        case let s as [String]: return s
        default: return String(describing: v)
        }
    }

    private static func write(_ data: Data) {
        let p = path
        if handle == nil { open(p) }
        if written + UInt64(data.count) > limit {
            try? handle?.close()
            handle = nil
            try? FileManager.default.removeItem(atPath: p + ".1")
            try? FileManager.default.moveItem(atPath: p, toPath: p + ".1")
            open(p)
        }
        guard let h = handle else { return }
        do {
            try h.write(contentsOf: data)
            written += UInt64(data.count)
        } catch {
            try? h.close()
            handle = nil // the disk filled up or the file moved: try again on the next event
        }
    }

    private static func open(_ p: String) {
        let fm = FileManager.default
        try? fm.createDirectory(atPath: (p as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        if !fm.fileExists(atPath: p) { fm.createFile(atPath: p, contents: nil, attributes: [.posixPermissions: 0o600]) }
        guard let h = FileHandle(forWritingAtPath: p) else { return }
        written = (try? h.seekToEnd()) ?? 0
        handle = h
    }
}
