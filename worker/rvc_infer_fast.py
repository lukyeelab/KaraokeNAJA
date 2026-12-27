"""VRAM-safe, fast RVC v2 inference wrapper for 6GB Windows GPUs (GTX 1060 6GB).

Avoids Windows WDDM Shared GPU Memory thrashing (5.6+ GB VRAM overflow on Applio's
default 40s FP32 chunks) by tuning chunk length to 12s (`x_pad=1, x_query=2, x_center=12,
x_max=14`) and emptying CUDA cache after F0 and after each chunk — keeping peak VRAM
well inside fast GDDR5 (~1.6-2.2 GB) while preserving full Pascal FP32 compute speed.
"""

from __future__ import annotations

import argparse
import math
import os
import sys
import time
from pathlib import Path


def _import_applio_converter(applio_dir: Path):
    """Supports both Applio 2026 (`backend/`) and legacy Applio (`rvc/`) directory layouts."""
    if (applio_dir / "backend" / "infer" / "infer.py").exists():
        from backend.configs.config import inference_config
        from backend.infer.infer import VoiceConverter

        return inference_config, VoiceConverter

    from rvc.configs.config import inference_config
    from rvc.infer.infer import VoiceConverter

    return inference_config, VoiceConverter


def main() -> None:
    parser = argparse.ArgumentParser(description="Fast 6GB-safe RVC v2 voice conversion wrapper")
    parser.add_argument("--applio-dir", required=True)
    parser.add_argument("--input-path", required=True)
    parser.add_argument("--output-path", required=True)
    parser.add_argument("--pth-path", required=True)
    parser.add_argument("--index-path", default="")
    parser.add_argument("--pitch", type=int, default=0)
    parser.add_argument("--index-rate", type=float, default=0.55)
    parser.add_argument("--volume-envelope", type=float, default=1.0)
    parser.add_argument("--protect", type=float, default=0.33)
    parser.add_argument("--f0-method", default="rmvpe")
    parser.add_argument("--embedder-model", default="contentvec")
    parser.add_argument("--vram-profile", default="6gb")
    args = parser.parse_args()

    applio_dir = Path(args.applio_dir).resolve()
    os.chdir(applio_dir)
    if str(applio_dir) not in sys.path:
        sys.path.insert(0, str(applio_dir))

    import soundfile as sf
    import torch

    inference_config, VoiceConverter = _import_applio_converter(applio_dir)

    t_start = time.monotonic()
    info = sf.info(args.input_path)
    dur_sec = float(info.duration or 0.0)

    cfg = inference_config()
    total_vram_gb = 0.0
    if torch.cuda.is_available():
        total_vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024**3)
        torch.cuda.reset_peak_memory_stats()

    if args.vram_profile == "6gb" or (0.0 < total_vram_gb <= 7.5):
        # 12s chunks cut O(L^2) ContentVec attention VRAM by ~10x vs 40s default,
        # preventing Windows Shared RAM paging on 6GB GPUs.
        cfg.x_pad = 1
        cfg.x_query = 2
        cfg.x_center = 12
        cfg.x_max = 14
    else:
        cfg.x_pad = 1
        cfg.x_query = 4
        cfg.x_center = 24
        cfg.x_max = 26

    est_chunks = max(1, math.ceil(dur_sec / max(1, cfg.x_center)))
    chunk_state = {"i": 0}

    print(
        f"INFER_STAGE: กำลังโหลดโมเดลเสียง & เตรียมการ์ดจอ ({cfg.x_center}s chunks)...",
        flush=True,
    )

    class FastVoiceConverter(VoiceConverter):
        def _attach_hooks(self):
            if self.vc is None or getattr(self.vc, "_bandbox_hooked", False):
                return
            orig_f0 = getattr(self.vc, "get_f0", None)
            orig_vc = getattr(self.vc, "voice_conversion", None)

            if callable(orig_f0):
                def wrapped_f0(*f_args, **f_kwargs):
                    t0 = time.monotonic()
                    print("INFER_STAGE: กำลังวิเคราะห์ทำนองเพลง (RMVPE)...", flush=True)
                    res = orig_f0(*f_args, **f_kwargs)
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                    print(f"INFER_METRIC: f0_sec={time.monotonic() - t0:.2f}", flush=True)
                    return res

                self.vc.get_f0 = wrapped_f0

            if callable(orig_vc):
                def wrapped_vc(*v_args, **v_kwargs):
                    chunk_state["i"] += 1
                    total_label = max(est_chunks, chunk_state["i"])
                    print(f"INFER_CHUNK: {chunk_state['i']}/{total_label}", flush=True)
                    out = orig_vc(*v_args, **v_kwargs)
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                    return out

                self.vc.voice_conversion = wrapped_vc

            self.vc._bandbox_hooked = True

        def get_vc(self, *g_args, **g_kwargs):
            res = super().get_vc(*g_args, **g_kwargs)
            self._attach_hooks()
            return res

        def setup_vc_instance(self):
            super().setup_vc_instance()
            self._attach_hooks()

    vc = FastVoiceConverter(cfg)
    vc.convert_audio(
        audio_input_path=args.input_path,
        audio_output_path=args.output_path,
        model_path=args.pth_path,
        index_path=args.index_path,
        pitch=args.pitch,
        f0_method=args.f0_method,
        index_rate=args.index_rate,
        volume_envelope=args.volume_envelope,
        protect=args.protect,
        embedder_model=args.embedder_model,
        export_format="WAV",
    )

    peak_mb = (
        round(torch.cuda.max_memory_allocated() / (1024**2), 1)
        if torch.cuda.is_available()
        else 0.0
    )
    elapsed = round(time.monotonic() - t_start, 2)
    print(f"INFER_DONE: sec={elapsed} peak_vram_mb={peak_mb} chunks={chunk_state['i']}", flush=True)


if __name__ == "__main__":
    main()
