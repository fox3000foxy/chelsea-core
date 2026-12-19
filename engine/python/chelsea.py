"""Legacy import shim: ``engine/python/chelsea.py`` -> ``chelsea_core._core``.

Phase 6 moved the canonical ctypes binding into the installable
Python package at ``python/chelsea_core/_core.py`` (extended with
phase-5-equivalent streaming/WAV/async adapters in sibling modules).
This file keeps the historical in-repo import working::

    import sys; sys.path.insert(0, "engine/python")
    from chelsea import ChelseaAudio, synthetic_embedding

It loads the canonical ``_core.py`` by file location (the core module
has no relative imports, so it loads standalone) and re-exports its
public names under the ``chelsea`` module name. New code should
prefer ``from chelsea_core import ...``, which also provides the
streaming, WAV, and async APIs. Streaming/WAV/async names are *not*
re-exported here; they live in ``chelsea_core.stream`` /
``chelsea_core.wav`` / ``chelsea_core.async_adapter``.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

_here = Path(__file__).resolve()
_core_path = _here.parents[2] / "python" / "chelsea_core" / "_core.py"
if not _core_path.is_file():
    raise ImportError(
        f"Cannot find canonical Chelsea Python core at {_core_path}; "
        "run from a full chelsea-core source checkout or install the "
        "chelsea_core package (python/pyproject.toml)"
    )

_spec = importlib.util.spec_from_file_location(__name__, _core_path)
if _spec is None or _spec.loader is None:  # pragma: no cover - importlib failure
    raise ImportError(f"Cannot load Chelsea Python core from {_core_path}")
_module = importlib.util.module_from_spec(_spec)
sys.modules[__name__] = _module
_spec.loader.exec_module(_module)

# Re-export the public core names from this shim module's namespace
# too, so ``from chelsea import ChelseaAudio`` sees the same objects
# whichever module object the importer ends up holding.
globals().update(
    {
        name: getattr(_module, name)
        for name in (
            "CHELSEA_OK",
            "CHELSEA_ERR_INVALID_ARGUMENT",
            "CHELSEA_ERR_INVALID_STATE",
            "CHELSEA_ERR_NOT_FOUND",
            "CHELSEA_ERR_ALREADY_EXISTS",
            "CHELSEA_ERR_INTERNAL",
            "FRAME_SAMPLES",
            "SAMPLE_RATE",
            "ChelseaError",
            "ChelseaAudio",
            "synthetic_embedding",
            "get_embedding_dim",
            "get_abi_version",
        )
    }
)
__all__ = _module.__all__  # type: ignore[attr-defined]
