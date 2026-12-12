#!/usr/bin/env python3
"""Jarvis voice: a Kokoro-82M text-to-speech worker (runs on this Mac, no cloud).

The Jarvis engine starts this on demand and stops it when idle.
Protocol: one JSON object per line on stdin, one JSON reply per line on stdout.
  -> {"id": "a1", "text": "Hello.", "voice": "bm_george", "speed": 1.0}
  <- {"id": "a1", "ok": true, "path": "/tmp/jarvis-tts-....wav", "seconds": 1.2, "ms": 410}
First line printed is {"ready": true, "voices": [...]} once the model is loaded.
"""
import json
import os
import sys
import tempfile
import time
import wave

import numpy as np
from kokoro_onnx import Kokoro

HOME = os.environ.get("JARVIS_HOME", os.path.expanduser("~/.jarvis"))
# Half precision by default (Dec 11): measured on this Mac's processor, 422 MB instead of 560 MB while loaded and about
# 10% faster per sentence. JARVIS_TTS_PRECISION=fp32 goes back to the full-precision model.
_FP16 = os.path.join(HOME, "tts", "kokoro-v1.0.fp16.onnx")
_FP32 = os.path.join(HOME, "tts", "kokoro-v1.0.onnx")
_DEFAULT = _FP16 if os.environ.get("JARVIS_TTS_PRECISION", "fp16") != "fp32" and os.path.exists(_FP16) else _FP32
MODEL = os.environ.get("JARVIS_TTS_MODEL_PATH", _DEFAULT)
VOICES = os.environ.get("JARVIS_TTS_VOICES_PATH", os.path.join(HOME, "tts", "voices-v1.0.bin"))
PAD = np.zeros(int(24000 * 0.06), dtype=np.float32)  # 60 ms of silence so the first syllable isn't clipped


def reply(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def load():
    """Load Kokoro on the performance cores only (the M1's efficiency cores slow it down)."""
    try:
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = int(os.environ.get("JARVIS_TTS_THREADS", "4"))
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        sess = ort.InferenceSession(MODEL, sess_options=opts, providers=["CPUExecutionProvider"])
        return Kokoro.from_session(sess, VOICES)
    except Exception:
        return Kokoro(MODEL, VOICES)


def main():
    try:
        k = load()
    except Exception as e:  # missing model files, bad install
        reply({"ready": False, "error": str(e)})
        return 1
    voices = sorted(k.get_voices())
    reply({"ready": True, "voices": voices})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            t0 = time.time()
            text = str(req.get("text", "")).strip()[:2000]
            if not text:
                raise ValueError("empty text")
            voice = req.get("voice") or "bm_george"
            if voice not in voices:
                voice = "bm_george"
            lang = "en-gb" if voice[:2] in ("bf", "bm") else "en-us"
            speed = float(req.get("speed") or 1.0)
            samples, sr = k.create(text, voice=voice, speed=speed, lang=lang)
            audio = np.concatenate([PAD, samples.astype(np.float32), PAD])
            pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype(np.int16)
            fd, path = tempfile.mkstemp(prefix="jarvis-tts-", suffix=".wav")
            os.close(fd)
            with wave.open(path, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(sr)
                w.writeframes(pcm.tobytes())
            reply({"id": req.get("id"), "ok": True, "path": path, "seconds": round(len(audio) / sr, 2), "ms": int((time.time() - t0) * 1000)})
        except Exception as e:
            reply({"id": req.get("id") if isinstance(req, dict) else None, "ok": False, "error": str(e)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
