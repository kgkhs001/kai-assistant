// Voice activity: is someone talking right now, or is it the room?
//
// Replaces a raw loudness threshold. A sound counts as voice only if it stands above an adaptive noise floor
// AND has the periodicity of a voiced sound (normalised autocorrelation at human pitch), or is much louder than
// the floor. Short clicks don't count: it takes about 60 ms of voice to enter speech, and 300 ms of quiet to leave.
//
// Light on purpose: about 1.6 M multiply-adds a second on a decimated 8 kHz signal, no model, no allocation per
// frame. No AVFoundation in this file so a harness can run it on recorded audio.

import Foundation

final class VoiceActivityDetector {
    struct Reading {
        var rms: Float        // of the raw buffer, 0…1, for the meter
        var speech: Bool
        var levelDB: Float    // this buffer, dBFS
        var floorDB: Float    // the room right now, dBFS
        var voicing: Float    // 0…1, the strongest pitch correlation in this buffer
    }

    private var rate = 0.0
    private var factor = 1
    private var windowN = 0, hopN = 0, minLag = 0, maxLag = 0
    private var ring: [Float] = []
    private var filled = 0, sinceHop = 0
    private var acc: Float = 0
    private var accN = 0
    private var hpIn: Float = 0, hpOut: Float = 0
    private var floorDB: Float = -60
    private var haveFloor = false
    private var recent: [Bool] = [false, false, false, false, false]
    private var recentAt = 0
    private var speaking = false
    private var hangFrames = 0
    private var frame: [Float] = []

    private func configure(_ sampleRate: Double) {
        rate = sampleRate
        factor = max(1, Int((sampleRate / 8000).rounded()))
        let r = sampleRate / Double(factor)
        windowN = max(64, Int(r * 0.040))
        hopN = max(32, Int(r * 0.020))
        minLag = max(2, Int(r / 400))
        maxLag = min(windowN / 2, Int(r / 75))
        ring = [Float](repeating: 0, count: windowN)
        frame = [Float](repeating: 0, count: windowN)
        filled = 0
        sinceHop = 0
        acc = 0
        accN = 0
        hpIn = 0
        hpOut = 0
    }

    func process(_ samples: UnsafePointer<Float>, count: Int, sampleRate: Double) -> Reading {
        guard count > 0, sampleRate > 0 else { return Reading(rms: 0, speech: speaking, levelDB: -120, floorDB: floorDB, voicing: 0) }
        if sampleRate != rate { configure(sampleRate) }
        var sum: Float = 0
        var bestVoicing: Float = 0
        var anySpeech = false
        for i in 0..<count {
            let x = samples[i]
            sum += x * x
            acc += x
            accN += 1
            guard accN == factor else { continue }
            let y = acc / Float(factor)
            acc = 0
            accN = 0
            // A gentle high-pass: mains hum and desk thumps aren't voice.
            hpOut = y - hpIn + 0.94 * hpOut
            hpIn = y
            ring[filled % windowN] = hpOut
            filled += 1
            sinceHop += 1
            if sinceHop >= hopN, filled >= windowN {
                sinceHop = 0
                let v = evaluateFrame()
                bestVoicing = max(bestVoicing, v)
                if speaking { anySpeech = true }
            }
        }
        let rms = (sum / Float(count)).squareRoot()
        return Reading(rms: rms, speech: speaking || anySpeech, levelDB: 20 * log10(max(rms, 1e-6)), floorDB: floorDB, voicing: bestVoicing)
    }

    /// One 40 ms frame every 20 ms. Returns its voicing.
    private func evaluateFrame() -> Float {
        let start = filled % windowN
        var energy: Float = 0
        for j in 0..<windowN {
            let v = ring[(start + j) % windowN]
            frame[j] = v
            energy += v * v
        }
        let db = 10 * log10(energy / Float(windowN) + 1e-12)
        var voicing: Float = 0
        if energy > 1e-9 {
            frame.withUnsafeBufferPointer { f in
                let n = windowN
                for lag in stride(from: minLag, through: maxLag, by: 1) {
                    var cross: Float = 0, a: Float = 0, b: Float = 0
                    for k in 0..<(n - lag) {
                        let p = f[k], q = f[k + lag]
                        cross += p * q
                        a += p * p
                        b += q * q
                    }
                    let d = (a * b).squareRoot()
                    if d > 1e-9 { voicing = max(voicing, cross / d) }
                }
            }
        }
        if !haveFloor {
            floorDB = db
            haveFloor = true
        }
        let snr = db - floorDB
        let audible = db > -68
        let isVoice: Bool
        if speaking {
            // Loud alone doesn't hold the gate: a fan that just came on has no pitch. Consonants are short enough for the hang-over.
            isVoice = audible && ((snr > 3.5 && voicing > 0.35) || (snr > 7 && voicing > 0.2))
        } else {
            isVoice = audible && ((snr > 5 && voicing > 0.55) || (snr > 9 && voicing > 0.35) || (snr > 20 && voicing > 0.15))
        }
        // The floor follows the room: it drops fast, climbs in about a second when nobody's talking, and climbs
        // slowly (about 15 s) even during "speech", so a fan or the TV can't hold the gate open forever.
        if db < floorDB {
            floorDB += 0.2 * (db - floorDB)
        } else {
            floorDB += (isVoice ? 0.0015 : 0.02) * (db - floorDB)
        }
        floorDB = min(-15, max(-95, floorDB))

        recent[recentAt] = isVoice
        recentAt = (recentAt + 1) % recent.count
        let votes = recent.reduce(0) { $0 + ($1 ? 1 : 0) }
        if speaking {
            if isVoice { hangFrames = 15 } else { hangFrames -= 1 } // 300 ms
            if hangFrames <= 0 { speaking = false }
        } else if votes >= 3 {
            speaking = true
            hangFrames = 15
        }
        return voicing
    }
}
