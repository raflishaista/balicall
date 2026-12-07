#!/usr/bin/env python3
"""Download and convert open model weights required by the BaliCall model host."""
import os
import subprocess
import sys
from pathlib import Path
from huggingface_hub import snapshot_download

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "models"


def ensure_snapshot(repo_id: str, target_dir: Path, revision: str | None = None, token: str | None = None):
    marker = target_dir / ".complete"
    if marker.exists():
        print(f"[✓] Already present: {target_dir.name} ({repo_id})")
        return
    print(f"[*] Downloading {repo_id} -> {target_dir} ...")
    target_dir.mkdir(parents=True, exist_ok=True)
    snapshot_download(
        repo_id=repo_id,
        revision=revision,
        local_dir=str(target_dir),
        token=token,
    )
    marker.write_text(f"{repo_id}@{revision or 'main'}\n", encoding="utf-8")
    print(f"[✓] Downloaded {target_dir.name}")


def ensure_small_id():
    target_dir = MODELS_DIR / "faster-whisper-small-id"
    if (target_dir / "model.bin").is_file():
        print(f"[✓] Already converted: {target_dir.name}")
        return
    print(f"[*] Converting anggiatm/whisper-small-id -> {target_dir} ...")
    converter = ROOT / "server" / "speech" / "convert_small_id.py"
    subprocess.run([sys.executable, str(converter), "--output", str(target_dir)], check=True)
    print(f"[✓] Converted {target_dir.name}")


def main():
    ensure_snapshot("Systran/faster-whisper-small", MODELS_DIR / "faster-whisper-small")
    ensure_small_id()
    ensure_snapshot(
        "Qwen/Qwen3-ASR-0.6B",
        MODELS_DIR / "qwen3-asr-0.6b",
        revision="5eb144179a02acc5e5ba31e748d22b0cf3e303b0",
    )
    ensure_snapshot(
        "PixelML/sea-asr-id",
        MODELS_DIR / "sea-asr-id",
        revision="90567734a716694f47982b00cfec80b454b7470a",
    )
    print("[*] Caching google/embeddinggemma-2 audio encoder in models/.hf-cache ...")
    hf_cache = MODELS_DIR / ".hf-cache" / "hub"
    hf_cache.mkdir(parents=True, exist_ok=True)
    snapshot_download(
        repo_id="google/embeddinggemma-2",
        revision="914f7f89142e33e77833254d9c9b90c3cef7303b",
        cache_dir=str(hf_cache),
    )
    print("[✓] Cached google/embeddinggemma-2")

    hf_token = os.getenv("HF_TOKEN", "").strip()
    pyannote_dir = MODELS_DIR / "pyannote-community-1"
    if (pyannote_dir / "config.yaml").is_file() or (pyannote_dir / ".complete").is_file():
        print(f"[✓] Already present: {pyannote_dir.name}")
    elif hf_token:
        ensure_snapshot(
            "pyannote/speaker-diarization-community-1",
            pyannote_dir,
            token=hf_token,
        )
    else:
        print(
            "[i] Skipping gated pyannote/speaker-diarization-community-1 (for port 8018). "
            "Set HF_TOKEN=hf_... (after accepting the model license on HuggingFace) and re-run to enable :8018."
        )


if __name__ == "__main__":
    main()
