#!/usr/bin/env python3
"""Speech recognition worker for Claudy.

Loads one onnx-asr model (GigaAM by default) plus Silero VAD once and then
answers JSON lines on stdin:

    {"id": "1", "path": "/tmp/voice.oga"}
    -> {"id": "1", "text": "...", "audioSeconds": 12.3, "elapsedMs": 950}

Telegram voice notes (OGG/Opus), WAV, FLAC and MP3 are decoded by libsndfile.
"""
import argparse
import json
import sys
import time

import numpy as np
import onnx_asr
import soundfile as sf


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def read_audio(path: str) -> tuple[np.ndarray, int]:
    waveform, sample_rate = sf.read(path, dtype="float32", always_2d=False)
    if waveform.ndim == 2:
        waveform = waveform.mean(axis=1)
    return np.ascontiguousarray(waveform, dtype=np.float32), int(sample_rate)


def main() -> int:
    parser = argparse.ArgumentParser(description="onnx-asr speech recognition worker")
    parser.add_argument("--model", default="gigaam-v4-e2e-rnnt")
    parser.add_argument("--quantization", default="int8", help="int8, or none for full precision")
    parser.add_argument("--language", default="", help="e.g. ru or ru-en for multilingual models")
    args = parser.parse_args()

    started = time.perf_counter()
    quantization = None if args.quantization.lower() in ("", "none", "fp32") else args.quantization
    model = onnx_asr.load_model(args.model, quantization=quantization)
    model = model.with_vad(onnx_asr.load_vad("silero"))
    emit({"ready": True, "model": args.model, "loadMs": round((time.perf_counter() - started) * 1000)})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            began = time.perf_counter()
            waveform, sample_rate = read_audio(request["path"])
            kwargs = {"sample_rate": sample_rate}
            if args.language:
                kwargs["language"] = args.language
            text = " ".join(segment.text.strip() for segment in model.recognize(waveform, **kwargs) if segment.text.strip())
            emit({
                "id": request_id,
                "text": text,
                "audioSeconds": round(len(waveform) / sample_rate, 2),
                "elapsedMs": round((time.perf_counter() - began) * 1000),
            })
        except Exception as error:  # noqa: BLE001 - report every failure to the bot
            emit({"id": request_id, "error": f"{type(error).__name__}: {error}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
