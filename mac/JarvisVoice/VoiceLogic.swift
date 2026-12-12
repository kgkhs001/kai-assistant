// The voice's decisions, as pure functions: is this the wake word, is he done talking, which device did he mean,
// which of his names did the recognizer mangle. Foundation only and no state of the app, so a harness can run
// them on real transcripts.

import Foundation

// MARK: - Words

struct VoiceToken {
    let norm: String
    let range: Range<String.Index>
}

enum VoiceText {
    /// Lowercase words with their place in the text. Apostrophes inside a word stay ("what's"); all other
    /// punctuation separates ("Hey, Kai." is hey + kai).
    static func tokens(_ s: String) -> [VoiceToken] {
        var out: [VoiceToken] = []
        var start: String.Index?
        var word = ""
        var i = s.startIndex
        while i < s.endIndex {
            let c = s[i]
            if c.isLetter || c.isNumber {
                if start == nil { start = i }
                word.append(c)
            } else if c == "'" || c == "’", start != nil {
                let next = s.index(after: i)
                if next < s.endIndex, s[next].isLetter { word.append("'") } else {
                    out.append(VoiceToken(norm: word.lowercased(), range: start!..<i))
                    start = nil
                    word = ""
                }
            } else if let st = start {
                out.append(VoiceToken(norm: word.lowercased(), range: st..<i))
                start = nil
                word = ""
            }
            i = s.index(after: i)
        }
        if let st = start { out.append(VoiceToken(norm: word.lowercased(), range: st..<s.endIndex)) }
        return out
    }

    static func words(_ s: String) -> [String] { tokens(s).map(\.norm) }

    /// The raw text from token `index` on (keeps his capitals and punctuation), without trailing punctuation clutter.
    static func text(from index: Int, tokens: [VoiceToken], in s: String) -> String {
        guard index < tokens.count else { return "" }
        return String(s[tokens[max(0, index)].range.lowerBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The raw text between two tokens, end exclusive.
    static func text(from a: Int, to b: Int, tokens: [VoiceToken], in s: String) -> String {
        guard a < b, a >= 0, b <= tokens.count else { return "" }
        return String(s[tokens[a].range.lowerBound..<tokens[b - 1].range.upperBound])
    }
}

// MARK: - Wake word

struct WakeMatch: Equatable {
    var tier: String          // exact | lead | lead_mid | alias | lone_alias | tail
    var matched: String       // the word(s) taken for the name, as recognized
    var wakeStart: Int        // word index of the name in the phrase
    var commandStart: Int     // word index where the command starts
    var commandEnd: Int?      // set only when the command comes before the name ("what's the weather, Kai")
}

enum WakeDecision: Equatable {
    case accept(WakeMatch)
    case pending(String)              // a lone soundalike: it counts only if he pauses after it
    case reject(reason: String, candidate: String)
    case none
}

struct WakeConfig {
    var exact: [[String]]
    /// Not English words a sentence starts with. At the start of a phrase these need nothing more.
    var rareAliases: Set<String> = []
    /// Words and names: need a command right after them.
    var strongAliases: Set<String> = []
    /// Common words he's likely to say to someone else: need a matching command, and are off in strict mode.
    var weakAliases: Set<String> = []

    /// `words` are the engine's spellings of the name. Only "Kai" has soundalikes so far: one syllable is what the
    /// recognizer has the most trouble with. Other names match their spellings only.
    init(words: [String], name: String) {
        exact = words.map { VoiceText.words($0) }.filter { !$0.isEmpty }
        if name.lowercased() == "kai" {
            // Measured on the on-device dictation model (see the voice report): "Kai" came back mostly as Kai or
            // Hi, then Kaya, Kay, Guy, Sky, Thai, Kayak.
            rareAliases = ["kaya", "kaye", "kaia", "khai", "cai", "kaii", "kye", "kie"]
            strongAliases = ["kay", "guy", "kayak", "tai", "thai", "ty", "chai", "kite", "kyle", "kia", "koi", "cy"]
            weakAliases = ["hi", "high", "sky", "why"]
        }
    }
}

enum WakeMatcher {
    static let fillers: Set<String> = ["um", "umm", "uh", "uhh", "er", "erm", "hmm", "so", "well", "oh", "and"]
    /// Said right before the name.
    static let leads: Set<String> = ["hey", "hay", "hi", "hello", "ok", "okay", "yo", "a", "eh", "oi"]
    /// Enough to make the name count anywhere in a phrase.
    static let strongLeads: Set<String> = ["hey", "ok", "okay", "yo"]
    /// After the name, these mean he's talking about someone, not to it.
    static let thirdPerson: Set<String> = ["said", "says", "told", "was", "has", "had", "and", "who", "wrote", "went",
                                           "thinks", "doesn't", "didn't", "wasn't", "isn't", "wants"]
    static let imperatives: Set<String> = [
        "open", "play", "pause", "stop", "resume", "set", "send", "text", "call", "email", "tell", "remind", "search",
        "find", "show", "turn", "make", "create", "add", "put", "move", "check", "write", "read", "start", "close",
        "book", "schedule", "give", "get", "take", "look", "go", "remember", "note", "summarize", "draft", "reply",
        "cancel", "delete", "mute", "unmute", "skip", "next", "connect", "disconnect", "switch", "run", "restart",
        "update", "install", "research", "translate", "ask", "pull", "bring", "use", "wait", "let's", "lets", "please",
    ]
    static let whWords: Set<String> = ["what's", "whats", "what", "where's", "where", "when's", "when", "who's", "who", "which"]
    static let questions: Set<String> = ["how", "how's", "is", "are", "do", "does", "did", "can", "could", "would", "will", "should", "may", "am", "any"]
    /// Things people say after "hi" to each other.
    static let greetings: [[String]] = [["what's", "up"], ["whats", "up"], ["what", "up"], ["what's", "going"], ["what's", "new"],
                                        ["what's", "happening"], ["what's", "your"], ["who's", "this"], ["who", "is"], ["what", "is", "up"]]
    /// "Why" is a sentence on its own terms: only verbs that can't follow it naturally.
    static let afterWhy: Set<String> = ["open", "play", "remind", "search", "show", "send", "text", "email", "add", "set", "turn", "schedule",
                                        "summarize", "draft", "mute", "skip"]

    /// Does the name start at word `i`? Returns how many words it takes.
    private static func exactLength(_ words: [String], at i: Int, _ config: WakeConfig) -> Int? {
        var best: Int?
        for form in config.exact where i + form.count <= words.count {
            if Array(words[i..<(i + form.count)]) == form, form.count > (best ?? 0) { best = form.count }
        }
        return best
    }

    private static func isCommandStart(_ w: String) -> Bool {
        imperatives.contains(w) || whWords.contains(w) || questions.contains(w)
    }

    /// Can this soundalike be followed by this next word and still mean the name?
    private static func follows(_ alias: String, _ next: String, _ words: [String], at i: Int, _ config: WakeConfig) -> Bool {
        if config.rareAliases.contains(alias) { return true }
        if config.strongAliases.contains(alias) { return isCommandStart(next) }
        switch alias {
        case "why":
            return afterWhy.contains(next)
        case "sky":
            return imperatives.contains(next) || whWords.contains(next)
        default: // hi, high: a greeting is the likelier reading unless a command plainly follows
            guard imperatives.contains(next) || whWords.contains(next) else { return false }
            return !greetings.contains { g in
                i + 1 + g.count <= words.count && Array(words[(i + 1)..<(i + 1 + g.count)]) == g
            }
        }
    }

    /// Decide about one phrase: the words since he last paused.
    /// - isolated: he has been quiet for a moment since the last word (the phrase is complete).
    /// - strict: recent false alarms; soundalikes that are common words don't count for now.
    /// - recentVoice: the voice detector heard a voice just now. Without one, a soundalike is the recognizer guessing.
    static func evaluate(words: [String], config: WakeConfig, isolated: Bool, strict: Bool, recentVoice: Bool) -> WakeDecision {
        let n = words.count
        guard n > 0 else { return .none }
        var i = 0
        while i < n - 1, fillers.contains(words[i]) { i += 1 }

        // The name at the start of the phrase, with or without "hey".
        if let k = exactLength(words, at: i, config) {
            if i + k < n, thirdPerson.contains(words[i + k]) {
                return .reject(reason: "third_person", candidate: words[i..<(i + k)].joined(separator: " "))
            }
            return .accept(WakeMatch(tier: "exact", matched: words[i..<(i + k)].joined(separator: " "), wakeStart: i, commandStart: i + k))
        }
        if leads.contains(words[i]), i + 1 < n, let k = exactLength(words, at: i + 1, config) {
            return .accept(WakeMatch(tier: "lead", matched: words[i..<(i + 1 + k)].joined(separator: " "), wakeStart: i + 1, commandStart: i + 1 + k))
        }
        // "...hey Kai, ..." later in a phrase: two words are hard to say by accident.
        if n >= 2 {
            for j in 0..<(n - 1) where strongLeads.contains(words[j]) {
                if let k = exactLength(words, at: j + 1, config) {
                    return .accept(WakeMatch(tier: "lead_mid", matched: words[j..<(j + 1 + k)].joined(separator: " "), wakeStart: j + 1, commandStart: j + 1 + k))
                }
            }
        }

        // A soundalike at the start of the phrase. ("hi" can be a lead or the name itself: "hi guy" vs "hi".)
        var a: Int?
        if leads.contains(words[i]), i + 1 < n, isAlias(words[i + 1], config) { a = i + 1 } else if isAlias(words[i], config) { a = i }
        if let a {
            let alias = words[a]
            let weak = config.weakAliases.contains(alias)
            if a + 1 < n {
                if weak, strict { return .reject(reason: "alias_strict", candidate: alias) }
                if follows(alias, words[a + 1], words, at: a, config) {
                    return .accept(WakeMatch(tier: "alias", matched: alias, wakeStart: a, commandStart: a + 1))
                }
                return .reject(reason: "alias_not_directive", candidate: alias)
            }
            // Only that word so far.
            if strict { return .reject(reason: "alias_strict", candidate: alias) }
            if !recentVoice { return .reject(reason: "alias_no_voice", candidate: alias) }
            if isolated { return .accept(WakeMatch(tier: "lone_alias", matched: alias, wakeStart: a, commandStart: a + 1)) }
            return .pending(alias)
        }

        // The name at the very end of something that reads as a command: "what's the weather, Kai".
        if isolated, n >= 2, n <= 12, isCommandStart(words[i]) {
            for form in config.exact where form.count < n && Array(words[(n - form.count)...]) == form {
                return .accept(WakeMatch(tier: "tail", matched: form.joined(separator: " "), wakeStart: n - form.count, commandStart: i, commandEnd: n - form.count))
            }
        }

        // The name somewhere else: he's talking about it, or to someone else.
        for j in 0..<n {
            if let k = exactLength(words, at: j, config) {
                return .reject(reason: "mid_phrase", candidate: words[j..<(j + k)].joined(separator: " "))
            }
        }
        return .none
    }

    private static func isAlias(_ w: String, _ config: WakeConfig) -> Bool {
        config.rareAliases.contains(w) || config.strongAliases.contains(w) || config.weakAliases.contains(w)
    }
}

/// False alarms tighten the rules for a while: called up twice in 2 minutes with nothing to say means a TV, a
/// call or a chat in the room. Common-word soundalikes stay off for 5 minutes; his name still works.
struct WakeGuard {
    private var strikes: [TimeInterval] = []
    private var strictUntil: TimeInterval = 0

    mutating func noteAbandoned(at now: TimeInterval) {
        strikes = strikes.filter { now - $0 < 120 } + [now]
        if strikes.count >= 2 { strictUntil = now + 300 }
    }

    mutating func noteCommand() { strikes.removeAll() }

    func isStrict(at now: TimeInterval) -> Bool { now < strictUntil }
}

/// "The recognizer stalled" means about eight seconds of talking in one stretch with no new word. A pause of more than
/// 3 s starts a new stretch, so the odd cough or click over a quiet hour doesn't add up to a stall (it did: one
/// restart at a 1% speech ratio). And a new session that hears the same nothing wasn't a fix: the sound isn't words
/// (music, a game, a call through the wall), so the next try waits longer (30 s, doubling to 10 min) and is a repeat.
struct StallGuard {
    static let needVoice = 8.0, stretchGap = 3.0, baseCooldown = 30.0, maxCooldown = 600.0

    private(set) var voiced = 0.0   // seconds of voice in this stretch since the transcript last changed
    private(set) var streak = 0     // new sessions since the recognizer last wrote a new word
    private var lastVoice: TimeInterval = -.infinity
    private var lastFix: TimeInterval = -.infinity

    var cooldown: Double { min(Self.maxCooldown, Self.baseCooldown * pow(2, Double(max(0, streak - 1)))) }

    mutating func noteVoice(_ dt: Double, at now: TimeInterval) {
        if now - lastVoice > Self.stretchGap { voiced = 0 }
        voiced += dt
        lastVoice = now
    }

    /// The transcript changed.
    mutating func noteChange() { voiced = 0 }

    /// A new word: whatever came before, the recognizer works.
    mutating func noteWords() { streak = 0 }

    /// Time for a new session? Afterwards `streak > 1` means the last one didn't help.
    mutating func shouldRestart(at now: TimeInterval, recentVoice: Bool) -> Bool {
        guard voiced > Self.needVoice, recentVoice, now - lastFix > cooldown else { return false }
        lastFix = now
        voiced = 0
        streak += 1
        return true
    }
}

// MARK: - Endpoint (is he done talking?)

enum EndpointPolicy: Equatable {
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

    /// How long the recognizer lags his voice, in seconds: new words mean he was talking about this long ago.
    static let recognizerLag: TimeInterval = 0.35
    /// A noisy room can hold the voice gate open with no new words coming. Stop waiting this long past the pause.
    /// 3.0 until Dec 11: 446 of 2,168 turns (21%) ended this way, each waiting 4.8 s after his last word. Now 1.2 s.
    static let noiseCapExtra: TimeInterval = 1.2

    /// Seconds of silence that mean he's finished: `pause` normally, longer mid-thought or with nothing said yet,
    /// shorter when the recognizer itself ended the sentence with . or ? (a false finish there is still caught by
    /// the "I wasn't finished" continuation window).
    static func requiredSilence(_ text: String, holding: Bool, pause: TimeInterval, confirming: Bool) -> TimeInterval {
        if confirming { return 0.9 }
        let words = VoiceText.words(text)
        let midThought = max(3.0, pause + 1.2)
        guard let last = words.last else { return holding ? max(5.0, pause) : max(4.0, pause + 2) }
        if continuers.contains(last) { return midThought }
        if openVerbs.contains(last), words.count == 1 || verbLeads.contains(words[words.count - 2]) { return midThought }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // A finished sentence: he's very likely done. 0.9 s instead of 1.26 (at the default 1.8 s pause); if he wasn't, he
        // keeps talking and the continue path picks it up.
        if words.count >= 3, let end = trimmed.last, end == "." || end == "?" || end == "!" { return max(0.8, pause * 0.5) }
        return pause
    }

    enum Decision: Equatable {
        case wait
        case finish(String)
    }

    /// sinceVoice: seconds since the voice detector last heard him. sinceGrowth: seconds since the transcript gained
    /// a word. New words count as voice, so a soft voice the detector misses can't get him cut off, and no new words
    /// plus a gate stuck open can't keep it waiting.
    static func decide(need: TimeInterval, sinceVoice: TimeInterval, sinceGrowth: TimeInterval) -> Decision {
        if min(sinceVoice, sinceGrowth + recognizerLag) >= need { return .finish("silence") }
        if sinceGrowth >= need + noiseCapExtra { return .finish("noise_cap") }
        return .wait
    }
}

// MARK: - Barge-in without echo cancellation

enum EchoText {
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
    /// "paused" in what it said accounts for "pause" in what it heard: the recognizer does that to an echo.
    static func newPhrase(_ phrases: [String], heard: String, said: String) -> String? {
        let spoken = said.split(separator: " ")
        return phrases.first { p in
            let own = p.contains(" ") ? count(p, in: said) : spoken.filter { $0 == p || ($0.hasPrefix(p) && $0.count <= p.count + 3) }.count
            return count(p, in: heard) > own
        }
    }
}

/// With no echo cancellation and its voice on speakers, the mic hears it. This estimates how loud that echo is
/// (mic level relative to its own playback level) and flags the mic being louder than the echo can explain.
struct EchoGate {
    private var offsets: [Float] = []
    private var hot: TimeInterval = 0
    private var quietOut: TimeInterval = 0
    /// How far above the echo the mic has to be, in dB.
    static let margin: Float = 7
    static let needHot: TimeInterval = 0.2

    mutating func reset() {
        offsets.removeAll()
        hot = 0
        quietOut = 0
    }

    private var expected: Float? {
        guard offsets.count >= 8 else { return nil }
        return offsets.sorted()[offsets.count / 2]
    }

    /// Feed one mic buffer. micDB/outDB in dBFS, speech from the voice detector, dt the buffer's length in seconds.
    /// True while he's talking over it.
    mutating func update(micDB: Float, outDB: Float, speech: Bool, dt: TimeInterval) -> Bool {
        if outDB < -38 {
            // It's between words. A voice now isn't the echo, once the room's tail has died away.
            quietOut += dt
            if quietOut > 0.25, speech { hot += dt } else if !speech { hot = 0 }
            return hot >= EchoGate.needHot
        }
        quietOut = 0
        let offset = micDB - outDB
        if let e = expected, speech, offset > e + EchoGate.margin {
            hot += dt
            return hot >= EchoGate.needHot
        }
        hot = 0
        offsets.append(offset)
        if offsets.count > 40 { offsets.removeFirst(offsets.count - 40) }
        return false
    }
}

// MARK: - Device names

enum NameMatch: Equatable {
    case match(Int)
    case ambiguous([Int])
    case none
}

enum NameMatcher {
    private static let ignored: Set<String> = ["my", "the", "a", "an", "krishna's", "krishnas", "krishna", "device", "to", "on", "please"]
    private static let synonyms: [String: String] = ["laptop": "macbook", "computer": "macbook", "mac": "macbook", "internal": "macbook", "builtin": "macbook",
                                                     "mic": "microphone", "speaker": "speakers", "earbuds": "buds", "earphones": "headphones"]

    static func normalize(_ s: String) -> [String] {
        let joined = s.lowercased().replacingOccurrences(of: "built in", with: "builtin").replacingOccurrences(of: "built-in", with: "builtin")
        return VoiceText.words(joined).filter { !ignored.contains($0) }.map { synonyms[$0] ?? $0 }
    }

    static func distance(_ a: String, _ b: String) -> Int {
        let x = Array(a), y = Array(b)
        if x.isEmpty { return y.count }
        if y.isEmpty { return x.count }
        var row = Array(0...y.count)
        for i in 1...x.count {
            var prev = row[0]
            row[0] = i
            for j in 1...y.count {
                let cur = row[j]
                row[j] = min(row[j] + 1, row[j - 1] + 1, prev + (x[i - 1] == y[j - 1] ? 0 : 1))
                prev = cur
            }
        }
        return row[y.count]
    }

    /// 0…100: how well this device name fits what he said.
    static func score(query: [String], name: [String]) -> Double {
        guard !query.isEmpty, !name.isEmpty else { return 0 }
        if query == name { return 100 }
        var hit = 0.0
        if query.count > 1, name.contains(query.joined()) { return 40 + 45 + 15 * (Double(query.count) / Double(name.count + query.count - 1)) } // "quiet comfort"
        for q in query {
            if name.contains(q) { hit += 1; continue }
            if name.contains(where: { $0.hasPrefix(q) && q.count >= 3 }) { hit += 0.8; continue }
            var near = false
            if q.count >= 4 {
                for w in name where w.count >= 4 && distance(q, w) * 4 <= max(q.count, w.count) { near = true }
            }
            if near { hit += 0.6 }
        }
        let ofQuery = hit / Double(query.count)
        guard ofQuery >= 0.5 else { return 0 }
        let ofName = hit / Double(name.count)
        return 40 + 45 * ofQuery + 15 * ofName
    }

    /// The device he means. Ties are ambiguous rather than a guess: connecting the wrong headset is annoying.
    static func best(query: String, names: [String]) -> NameMatch {
        let q = normalize(query)
        let scored = names.enumerated().map { (i, n) in (i, score(query: q, name: normalize(n))) }.filter { $0.1 > 0 }.sorted { $0.1 > $1.1 }
        guard let top = scored.first else { return .none }
        let close = scored.filter { top.1 - $0.1 < 1.5 }
        return close.count > 1 ? .ambiguous(close.map(\.0)) : .match(top.0)
    }
}

// MARK: - His names for things

/// The recognizer hears "Kanha" as "Connor" and "TruckDay" as "truck day". Contextual strings help but don't
/// always win, so the finished command gets one more pass against his vocabulary.
enum VocabularyCorrector {
    /// Mishearings he has actually reported or the recognizer produced in tests. Applied only for names that are
    /// in his vocabulary. ~/.jarvis/voice-aliases.json adds more without a rebuild.
    static let seedAliases: [String: [String]] = [
        "Kanha": ["Connor", "Conner", "Khanna", "Kaha", "Khanha", "Kenva"],
        "TruckDay": ["truck day", "drug day", "truck date"],
        "Supabase": ["super base", "superbase", "super bass", "super vase"],
        "Vercel": ["versal", "vercell", "versel"],
        "Samruddhi": ["samrudhi", "samurdhi"],
        "Yuvraj": ["yuv raj", "you raj"],
        "Pankaj": ["pan kaj"],
    ]

    /// A rough sound key: the consonants, with sound-alike ones folded together. "truck day" and "drug day" and
    /// "TruckDay" all give TRKT.
    static func soundKey(_ s: String) -> String {
        let t = s.lowercased().replacingOccurrences(of: "ck", with: "k").replacingOccurrences(of: "ph", with: "f")
            .replacingOccurrences(of: "qu", with: "k").replacingOccurrences(of: "ch", with: "c")
        var out = ""
        for c in t {
            let m: Character?
            switch c {
            case "t", "d": m = "T"
            case "k", "g", "c", "q": m = "K"
            case "p", "b": m = "P"
            case "f", "v": m = "F"
            case "s", "z", "x": m = "S"
            case "m", "n": m = "N"
            case "l": m = "L"
            case "r": m = "R"
            case "j": m = "J"
            default: m = nil
            }
            if let m, out.last != m { out.append(m) }
        }
        return out
    }

    /// Little words that glue a sentence together. Run together with the next word they sound like anything: "the right"
    /// and "through the" both come out TRKT, the same as TruckDay, and "I'm ready" is Marathi (voice-events, Nov-Dec 2026).
    static let glue: Set<String> = ["a", "an", "the", "i", "im", "i'm", "it", "its", "it's", "is", "was", "be", "at", "all", "in", "on", "to", "of", "or", "and", "but", "with", "through", "that", "this", "there", "their", "my", "me", "we", "you", "your", "our", "so", "some", "more", "any", "no", "not", "do", "did", "go", "get", "got", "can", "will", "would", "right", "ready", "now", "then", "up", "out"]

    /// `isWord`: true for an ordinary dictionary word (those aren't "fixed" on sound alone).
    static func correct(_ text: String, vocabulary: [String], aliases: [String: [String]], isWord: (String) -> Bool) -> (text: String, changes: [(from: String, to: String)]) {
        let tokens = VoiceText.tokens(text)
        guard !tokens.isEmpty else { return (text, []) }
        let names = vocabulary.filter { !$0.isEmpty }
        var table: [(words: [String], to: String)] = []
        for name in names {
            for a in (aliases[name] ?? []) { table.append((VoiceText.words(a), name)) }
        }
        table.sort { $0.words.count > $1.words.count }

        struct Edit { let a: Int; let b: Int; let to: String }
        var edits: [Edit] = []
        var i = 0
        scan: while i < tokens.count {
            // 1. Known mishearings.
            for entry in table where !entry.words.isEmpty && i + entry.words.count <= tokens.count {
                if tokens[i..<(i + entry.words.count)].map(\.norm) == entry.words {
                    edits.append(Edit(a: i, b: i + entry.words.count, to: entry.to))
                    i += entry.words.count
                    continue scan
                }
            }
            for name in names {
                let compact = VoiceText.words(name).joined()
                guard compact.count >= 4 else { continue }
                // 2. Same letters, split or cased differently: "truck day" -> "TruckDay", "linkedin" -> "LinkedIn".
                var found = false
                for span in 1...3 where i + span <= tokens.count {
                    let window = tokens[i..<(i + span)].map(\.norm)
                    if window.joined() == compact {
                        let original = String(text[tokens[i].range.lowerBound..<tokens[i + span - 1].range.upperBound])
                        if original != name { edits.append(Edit(a: i, b: i + span, to: name)) }
                        i += span
                        found = true
                        break
                    }
                }
                if found { continue scan }
                // 3. Same sound, only for one-word names long enough to be safe.
                guard !name.contains(" "), compact.count >= 6 else { continue }
                let key = soundKey(compact)
                guard key.count >= 3 else { continue }
                let w = tokens[i].norm
                if w.count >= 4, !isWord(w) {
                    let k = soundKey(w)
                    // Near misses only for names with plenty of sound to go on: "Bursell" isn't Prisma, "Saturday" isn't Stripe.
                    if k == key || (k.count >= 5 && key.count >= 5 && NameMatcher.distance(k, key) <= 1) {
                        edits.append(Edit(a: i, b: i + 1, to: name))
                        i += 1
                        continue scan
                    }
                }
                // Two words run together: only when neither is a little word and they aren't both real words ("long time"
                // isn't LinkedIn, "was busy" isn't Supabase). Real two-word mishearings go in the aliases instead.
                if i + 1 < tokens.count, w.count >= 3, tokens[i + 1].norm.count >= 3,
                   !glue.contains(w), !glue.contains(tokens[i + 1].norm), !(isWord(w) && isWord(tokens[i + 1].norm)),
                   soundKey(w + tokens[i + 1].norm) == key {
                    edits.append(Edit(a: i, b: i + 2, to: name))
                    i += 2
                    continue scan
                }
            }
            i += 1
        }
        guard !edits.isEmpty else { return (text, []) }
        var out = text
        var changes: [(from: String, to: String)] = []
        for e in edits.reversed() {
            let r = tokens[e.a].range.lowerBound..<tokens[e.b - 1].range.upperBound
            changes.insert((String(text[r]), e.to), at: 0)
            out.replaceSubrange(r, with: e.to)
        }
        return (out, changes)
    }
}
