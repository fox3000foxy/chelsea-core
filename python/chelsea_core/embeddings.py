"""Optional embedding catalog/loader (phase 7) — pure-Python layer.

Mirrors ``lib/embeddings.cjs`` in the Node package and the shared
C++ core loader. Phase 9 adds the seven allowlisted built-in
embeddings (see the "Built-in catalog" section at the end of this
module; the private Fortune embedding and Beatrice/Flamingo-pack
weights remain excluded). Custom catalogs reference user-supplied
embedding files:

.. code-block:: json

    {
      "schema_version": 1,
      "embeddings": [
        {"id": "my-voice", "file": "voices/my-voice.f32",
         "engine": "meanvc2", "dim": 256,
         "sha256": "<64 lowercase hex chars>",
         "license": "rights note recorded by the catalog author",
         "source": "provenance note recorded by the catalog author"}
      ]
    }

File formats: raw little-endian float32 (``.f32``, exactly
``dim * 4`` bytes) or NumPy ``.npy`` v1/v2 with descr ``<f4``,
``fortran_order`` False and shape ``(dim,)`` or ``(1, dim)``. Files
are capped at 1 MiB; every value must be finite.

Validation (all entries, including file hashes, BEFORE any
registration): ``schema_version`` 1; 1..1024 unique entries; ``id``
``[a-z0-9][a-z0-9._-]{0,63}`` with no ``..``; ``file`` a relative
``.f32``/``.npy`` path with no ``..`` segment or backslash;
``engine`` exactly ``"meanvc2"`` (Beatrice/Flamingo weights are a
different embedding space and are rejected); ``dim`` equal to the
expected dimension (256); optional ``sha256`` pin that must match;
optional bounded ``license``/``source`` provenance strings.

Registration delegates to the handle: a native
:class:`~chelsea_core._core.ChelseaAudio` handle re-validates from
disk via ``register_embedding_file`` (shared C++ loader); any other
handle exposing ``register_embedding(name, values)`` receives the
purely loaded values. :func:`load_embedding_catalog_async` also
accepts awaitable registrations (e.g.
:class:`~chelsea_core.async_adapter.AsyncChelseaHandle`).

See ``docs/embeddings.md`` for the full format/provenance/rights spec.

Example
-------
>>> import tempfile, pathlib
>>> from array import array
>>> d = pathlib.Path(tempfile.mkdtemp())
>>> _ = (d / "v.f32").write_bytes(array("f", [0.0] * 256).tobytes())
>>> info = inspect_embedding_file(d / "v.f32")  # doctest: +ELLIPSIS
>>> info.dim, len(info.sha256)
(256, 64)
"""

from __future__ import annotations

import hashlib
import inspect
import json
import math
import os
import re
import struct
from array import array
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping

from ._core import ChelseaError, CHELSEA_ERR_INVALID_ARGUMENT, CHELSEA_ERR_NOT_FOUND

#: Default expected speaker-embedding dimension (current model pack).
DEFAULT_EMBEDDING_DIM = 256
#: Hard cap on one embedding file (``.f32`` is 1024 bytes at dim 256).
MAX_EMBEDDING_FILE_BYTES = 1024 * 1024
#: Hard cap on one catalog manifest file.
MAX_CATALOG_BYTES = 1024 * 1024
#: Maximum number of entries in one catalog.
MAX_CATALOG_ENTRIES = 1024

_ID_RE = re.compile(r"\A[a-z0-9][a-z0-9._-]{0,63}\Z")
_SHA256_RE = re.compile(r"\A[0-9a-f]{64}\Z")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")

__all__ = [
    "DEFAULT_EMBEDDING_DIM",
    "MAX_EMBEDDING_FILE_BYTES",
    "MAX_CATALOG_BYTES",
    "MAX_CATALOG_ENTRIES",
    "BUILTIN_EMBEDDING_IDS",
    "EmbeddingCatalogEntry",
    "EmbeddingCatalog",
    "LoadedEmbedding",
    "EmbeddingFileInfo",
    "RegisteredEmbeddingSummary",
    "BuiltinEmbeddingInfo",
    "LoadedBuiltinEmbedding",
    "parse_embedding_catalog",
    "load_embedding_file",
    "inspect_embedding_file",
    "load_embedding_catalog",
    "load_embedding_catalog_async",
    "list_builtin_embeddings",
    "inspect_builtin_embedding",
    "load_builtin_embedding",
    "load_builtin_catalog",
    "load_builtin_catalog_async",
]


def _invalid(message: str) -> ChelseaError:
    return ChelseaError(CHELSEA_ERR_INVALID_ARGUMENT, message)


@dataclass(frozen=True)
class EmbeddingCatalogEntry:
    """One validated catalog entry (file resolved against the catalog dir)."""

    id: str
    file: str
    resolved_path: Path
    engine: str = "meanvc2"
    dim: int = DEFAULT_EMBEDDING_DIM
    sha256: str | None = None
    license: str | None = None
    source: str | None = None


@dataclass(frozen=True)
class EmbeddingCatalog:
    """A validated catalog manifest (schema_version 1)."""

    schema_version: int
    base_dir: Path
    entries: tuple[EmbeddingCatalogEntry, ...]


@dataclass(frozen=True)
class LoadedEmbedding:
    """A loaded embedding file: values plus file facts."""

    values: array
    dim: int
    bytes: int
    sha256: str


@dataclass(frozen=True)
class EmbeddingFileInfo:
    """File facts for one embedding file (values discarded)."""

    dim: int
    bytes: int
    sha256: str


@dataclass(frozen=True)
class RegisteredEmbeddingSummary:
    """Per-entry summary returned after catalog registration (no values)."""

    id: str
    file: str
    engine: str
    dim: int
    sha256: str
    license: str | None
    source: str | None


def _expected_dim(value: int | None) -> int:
    if value is None:
        return DEFAULT_EMBEDDING_DIM
    if not isinstance(value, int) or isinstance(value, bool) or value < 1 or value > MAX_EMBEDDING_FILE_BYTES // 4:
        raise _invalid(f"Invalid expected_dim: must be a positive integer (got {value!r})")
    return value


def _provenance_field(value: Any, field: str, entry_id: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or len(value) > 512 or _CONTROL_RE.search(value):
        raise _invalid(
            f"Invalid embedding catalog entry '{entry_id}': {field} must be a "
            "string of at most 512 characters without control characters"
        )
    return value


def parse_embedding_catalog(
    input: str | bytes | Mapping[str, Any],
    base_dir: str | os.PathLike | None = None,
    *,
    expected_dim: int | None = None,
) -> EmbeddingCatalog:
    """Parse + validate a catalog manifest (JSON text/bytes or mapping).

    Entry files resolve against ``base_dir`` (default: cwd). No files
    are read and nothing is registered by this function.
    """
    dim = _expected_dim(expected_dim)
    base = Path(base_dir).resolve() if base_dir is not None else Path.cwd()
    doc: Any = input
    if isinstance(input, (str, bytes)):
        text = input.decode("utf-8") if isinstance(input, bytes) else input
        if len(text.encode("utf-8")) > MAX_CATALOG_BYTES:
            raise _invalid(f"Invalid embedding catalog: manifest exceeds {MAX_CATALOG_BYTES} bytes")
        try:
            doc = json.loads(text)
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise _invalid(f"Invalid embedding catalog: not valid JSON ({exc})") from exc
    if not isinstance(doc, Mapping):
        raise _invalid("Invalid embedding catalog: top level must be an object")
    if doc.get("schema_version") != 1:
        raise _invalid(
            f"Invalid embedding catalog: schema_version must be 1 (got {doc.get('schema_version')!r})"
        )
    raw_entries = doc.get("embeddings")
    if not isinstance(raw_entries, list) or not (1 <= len(raw_entries) <= MAX_CATALOG_ENTRIES):
        raise _invalid(
            f"Invalid embedding catalog: embeddings must be an array of 1..{MAX_CATALOG_ENTRIES} entries"
        )
    seen: set[str] = set()
    entries: list[EmbeddingCatalogEntry] = []
    for raw in raw_entries:
        if not isinstance(raw, Mapping):
            raise _invalid("Invalid embedding catalog: each entry must be an object")
        entry_id = raw.get("id")
        if not isinstance(entry_id, str) or not _ID_RE.match(entry_id) or ".." in entry_id:
            raise _invalid(
                f"Invalid embedding catalog entry id {entry_id!r}: expected "
                "[a-z0-9][a-z0-9._-]{0,63} with no '..'"
            )
        if entry_id in seen:
            raise _invalid(f"Invalid embedding catalog: duplicate embedding id '{entry_id}'")
        seen.add(entry_id)
        file_value = raw.get("file")
        if (
            not isinstance(file_value, str)
            or not file_value
            or len(file_value) > 512
            or os.path.isabs(file_value)
            or re.match(r"\A[a-zA-Z]:", file_value)
            or "\\" in file_value
            or ".." in file_value.split("/")
            or not (file_value.endswith(".f32") or file_value.endswith(".npy"))
        ):
            raise _invalid(
                f"Invalid embedding catalog entry '{entry_id}': file must be a "
                f"relative .f32/.npy path without '..' or backslashes (got {file_value!r})"
            )
        if raw.get("engine") != "meanvc2":
            raise _invalid(
                f"Invalid embedding catalog entry '{entry_id}': engine must be "
                f"\"meanvc2\" (got {raw.get('engine')!r}); Beatrice/Flamingo "
                "weights use a different embedding space and must not be "
                "registered as MeanVC2 embeddings"
            )
        entry_dim = raw.get("dim", dim)
        if entry_dim != dim:
            raise _invalid(
                f"Invalid embedding catalog entry '{entry_id}': dim must be {dim} (got {entry_dim!r})"
            )
        sha256 = raw.get("sha256")
        if sha256 is not None and (not isinstance(sha256, str) or not _SHA256_RE.match(sha256)):
            raise _invalid(
                f"Invalid embedding catalog entry '{entry_id}': sha256 must be 64 lowercase hex characters"
            )
        entries.append(EmbeddingCatalogEntry(
            id=entry_id,
            file=file_value,
            resolved_path=(base / file_value).resolve(),
            engine="meanvc2",
            dim=dim,
            sha256=sha256,
            license=_provenance_field(raw.get("license"), "license", entry_id),
            source=_provenance_field(raw.get("source"), "source", entry_id),
        ))
    return EmbeddingCatalog(schema_version=1, base_dir=base, entries=tuple(entries))


def _parse_npy(data: bytes, file_for_message: str) -> array:
    """Restricted .npy parser mirroring the C++/JS loaders exactly."""

    def bad(why: str) -> ChelseaError:
        return _invalid(f"Invalid embedding .npy file {file_for_message}: {why}")

    if len(data) < 10 or data[0] != 0x93 or data[1:6] != b"NUMPY":
        raise bad("missing .npy magic")
    major = data[6]
    if major == 1:
        header_len = struct.unpack_from("<H", data, 8)[0]
        header_off = 10
    elif major in (2, 3):
        if len(data) < 12:
            raise bad("truncated header")
        header_len = struct.unpack_from("<I", data, 8)[0]
        header_off = 12
    else:
        raise bad(f"unsupported .npy version {major}")
    if header_off + header_len > len(data):
        raise bad("header extends past end of file")
    header = data[header_off:header_off + header_len].decode("latin1")
    if "<f4" not in header or "float32" in header:
        raise bad("descr must be little-endian float32 ('<f4')")
    fa = header.find("fortran_order")
    if fa != -1:
        colon = header.find(":", fa)
        start = colon if colon != -1 else fa
        end = start + 1
        while end < len(header) and header[end] not in ",}":
            end += 1
        if "True" in header[start:end]:
            raise bad("fortran_order arrays are not supported")
    sa = header.find("shape")
    if sa == -1:
        raise bad("missing shape")
    open_paren = header.find("(", sa)
    close_paren = header.find(")", open_paren) if open_paren != -1 else -1
    if open_paren == -1 or close_paren == -1:
        raise bad("malformed shape")
    parts = [p.strip() for p in header[open_paren + 1:close_paren].split(",") if p.strip()]
    shape: list[int] = []
    for part in parts:
        if not part.isdigit():
            raise bad("malformed shape entry")
        shape.append(int(part))
    if not (len(shape) == 1 or (len(shape) == 2 and shape[0] == 1)):
        raise bad("shape must be (dim,) or (1, dim)")
    total = shape[-1]
    payload = data[header_off + header_len:]
    if len(payload) != total * 4:
        raise bad(f"data size does not match shape (expected {total * 4} bytes, got {len(payload)})")
    values = array("f")
    values.frombytes(payload)
    if struct.pack("<f", 1.0) != struct.pack("=f", 1.0):  # pragma: no cover - big-endian hosts
        values.byteswap()
    return values


def load_embedding_file(
    path: str | os.PathLike,
    *,
    expected_dim: int | None = None,
) -> LoadedEmbedding:
    """Load + validate one embedding file (``.f32`` raw f32le or restricted ``.npy``)."""
    dim = _expected_dim(expected_dim)
    if not isinstance(path, (str, os.PathLike)) or not str(path):
        raise _invalid("Embedding file path must be a non-empty string")
    abs_path = Path(path).resolve()
    try:
        size = abs_path.stat().st_size
    except OSError as exc:
        raise _invalid(f"Cannot open embedding file: {abs_path} ({exc})") from exc
    if size > MAX_EMBEDDING_FILE_BYTES:
        raise _invalid(f"Embedding file too large ({size} bytes, max {MAX_EMBEDDING_FILE_BYTES}): {abs_path}")
    data = abs_path.read_bytes()
    sha256 = hashlib.sha256(data).hexdigest()
    name = str(abs_path)
    if name.endswith(".npy"):
        values = _parse_npy(data, name)
    elif name.endswith(".f32"):
        if len(data) % 4 != 0:
            raise _invalid(f"Invalid embedding .f32 file {name}: size is not a multiple of 4 bytes")
        values = array("f")
        values.frombytes(data)
        if struct.pack("<f", 1.0) != struct.pack("=f", 1.0):  # pragma: no cover - big-endian hosts
            values.byteswap()
    else:
        raise _invalid(f"Unsupported embedding file extension (expected .f32 or .npy): {name}")
    if len(values) != dim:
        raise _invalid(f"Invalid embedding file {name}: dimension mismatch (got {len(values)}, expected {dim})")
    for i, v in enumerate(values):
        if not math.isfinite(v):
            raise _invalid(f"Invalid embedding file {name}: must contain only finite values (index {i} is {v})")
    return LoadedEmbedding(values=values, dim=len(values), bytes=len(data), sha256=sha256)


def inspect_embedding_file(
    path: str | os.PathLike,
    *,
    expected_dim: int | None = None,
) -> EmbeddingFileInfo:
    """Inspect one embedding file (fully parsed + finite-checked, values discarded)."""
    loaded = load_embedding_file(path, expected_dim=expected_dim)
    return EmbeddingFileInfo(dim=loaded.dim, bytes=loaded.bytes, sha256=loaded.sha256)


def _load_and_validate_catalog(
    catalog_path: str | os.PathLike,
    *,
    expected_dim: int | None,
    require_sha256: bool,
) -> tuple[EmbeddingCatalog, dict[str, LoadedEmbedding]]:
    if not isinstance(catalog_path, (str, os.PathLike)) or not str(catalog_path):
        raise _invalid("Catalog path must be a non-empty string")
    abs_catalog = Path(catalog_path).resolve()
    try:
        size = abs_catalog.stat().st_size
    except OSError as exc:
        raise _invalid(f"Cannot open embedding catalog: {abs_catalog} ({exc})") from exc
    if size > MAX_CATALOG_BYTES:
        raise _invalid(f"Embedding catalog too large ({size} bytes, max {MAX_CATALOG_BYTES}): {abs_catalog}")
    catalog = parse_embedding_catalog(
        abs_catalog.read_text(encoding="utf-8"),
        abs_catalog.parent,
        expected_dim=expected_dim,
    )
    loaded_by_id: dict[str, LoadedEmbedding] = {}
    for entry in catalog.entries:
        if require_sha256 and not entry.sha256:
            raise _invalid(f"Invalid embedding catalog entry '{entry.id}': sha256 pin is required by require_sha256")
        loaded = load_embedding_file(entry.resolved_path, expected_dim=expected_dim)
        if entry.sha256 and entry.sha256 != loaded.sha256:
            raise _invalid(
                f"Embedding file sha256 mismatch for '{entry.id}': got {loaded.sha256}, "
                f"expected {entry.sha256} ({entry.resolved_path})"
            )
        loaded_by_id[entry.id] = loaded
    return catalog, loaded_by_id


def _summary(catalog: EmbeddingCatalog, loaded_by_id: Mapping[str, LoadedEmbedding]) -> list[RegisteredEmbeddingSummary]:
    return [
        RegisteredEmbeddingSummary(
            id=e.id, file=e.file, engine=e.engine, dim=e.dim,
            sha256=loaded_by_id[e.id].sha256, license=e.license, source=e.source,
        )
        for e in catalog.entries
    ]


def load_embedding_catalog(
    handle: Any,
    catalog_path: str | os.PathLike,
    *,
    overwrite: bool = False,
    require_sha256: bool = False,
    expected_dim: int | None = None,
) -> list[RegisteredEmbeddingSummary]:
    """Load a JSON catalog and register every entry on a sync ``handle``.

    Delegates per entry to ``handle.register_embedding_file`` when
    present (native handles re-validate from disk), else to
    ``handle.register_embedding(name, values, overwrite)``. All files
    and hashes are validated before the first registration.
    """
    if handle is None:
        raise _invalid("load_embedding_catalog requires a Chelsea handle")
    has_file = callable(getattr(handle, "register_embedding_file", None))
    has_register = callable(getattr(handle, "register_embedding", None))
    if not has_file and not has_register:
        raise _invalid("load_embedding_catalog handle must expose register_embedding_file() or register_embedding()")
    catalog, loaded_by_id = _load_and_validate_catalog(
        catalog_path, expected_dim=expected_dim, require_sha256=require_sha256)
    for entry in catalog.entries:
        if has_file:
            handle.register_embedding_file(
                entry.id, str(entry.resolved_path),
                sha256=entry.sha256, overwrite=overwrite)
        else:
            handle.register_embedding(entry.id, loaded_by_id[entry.id].values, overwrite)
    return _summary(catalog, loaded_by_id)


async def load_embedding_catalog_async(
    handle: Any,
    catalog_path: str | os.PathLike,
    *,
    overwrite: bool = False,
    require_sha256: bool = False,
    expected_dim: int | None = None,
) -> list[RegisteredEmbeddingSummary]:
    """Async variant of :func:`load_embedding_catalog` (awaitable registrations OK)."""
    if handle is None:
        raise _invalid("load_embedding_catalog_async requires a Chelsea handle")
    has_file = callable(getattr(handle, "register_embedding_file", None))
    has_register = callable(getattr(handle, "register_embedding", None))
    if not has_file and not has_register:
        raise _invalid("load_embedding_catalog_async handle must expose register_embedding_file() or register_embedding()")
    catalog, loaded_by_id = _load_and_validate_catalog(
        catalog_path, expected_dim=expected_dim, require_sha256=require_sha256)
    for entry in catalog.entries:
        if has_file:
            result = handle.register_embedding_file(
                entry.id, str(entry.resolved_path),
                sha256=entry.sha256, overwrite=overwrite)
        else:
            result = handle.register_embedding(entry.id, loaded_by_id[entry.id].values, overwrite)
        if inspect.isawaitable(result):
            await result
    return _summary(catalog, loaded_by_id)


# --- Built-in catalog (phase 9) -------------------------------------------
#
# Exactly seven allowlisted MeanVC2 embeddings ship with the package
# (``builtins/`` next to this module; canonical copy in
# ``embeddings/builtins/`` at the repo root, also embedded in
# libchelsea): skye, sebastien, axel, harper, quinn, justus, solara —
# the voices pinned by the original public Voracle catalog
# (fox3000foxy/Voracle voices.json), each 1024 raw bytes / 256 finite
# float32 values. The private Fortune embedding and all
# Beatrice/Flamingo-pack weights are excluded. Redistribution in
# Chelsea Core was confirmed by the project owner (phase 9); no
# license name is asserted here — see docs/embeddings.md.

#: Built-in embedding ids in catalog order.
BUILTIN_EMBEDDING_IDS: tuple[str, ...] = (
    "skye",
    "sebastien",
    "axel",
    "harper",
    "quinn",
    "justus",
    "solara",
)

_BUILTINS_DIR = Path(__file__).resolve().parent / "builtins"


@dataclass(frozen=True)
class BuiltinEmbeddingInfo:
    """One built-in embedding entry (manifest facts, no values)."""

    id: str
    file: str
    engine: str = "meanvc2"
    dim: int = DEFAULT_EMBEDDING_DIM
    bytes: int = 0
    sha256: str = ""
    license: str | None = None
    source: str | None = None


@dataclass(frozen=True)
class LoadedBuiltinEmbedding:
    """A loaded built-in embedding: values plus entry facts."""

    id: str
    values: array
    dim: int
    bytes: int
    sha256: str
    license: str | None
    source: str | None


_builtin_cache: list[tuple[BuiltinEmbeddingInfo, Path, LoadedEmbedding]] | None = None


def _verified_builtins() -> list[tuple[BuiltinEmbeddingInfo, Path, LoadedEmbedding]]:
    """Parse + fully verify the bundled built-in catalog (cached)."""
    global _builtin_cache
    if _builtin_cache is not None:
        return _builtin_cache
    catalog_path = _BUILTINS_DIR / "catalog.json"
    try:
        text = catalog_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise _invalid(f"Cannot open built-in embedding catalog: {catalog_path} ({exc})") from exc
    catalog = parse_embedding_catalog(text, _BUILTINS_DIR)
    ids = [e.id for e in catalog.entries]
    if ids != list(BUILTIN_EMBEDDING_IDS):
        raise _invalid(
            f"Built-in catalog ids mismatch (got {ids}, expected {list(BUILTIN_EMBEDDING_IDS)})"
        )
    verified: list[tuple[BuiltinEmbeddingInfo, Path, LoadedEmbedding]] = []
    for entry in catalog.entries:
        loaded = load_embedding_file(entry.resolved_path)
        if entry.sha256 and entry.sha256 != loaded.sha256:
            raise _invalid(
                f"Built-in embedding sha256 mismatch for '{entry.id}': got {loaded.sha256}, "
                f"expected {entry.sha256} ({entry.resolved_path})"
            )
        info = BuiltinEmbeddingInfo(
            id=entry.id, file=entry.file, engine=entry.engine, dim=loaded.dim,
            bytes=loaded.bytes, sha256=loaded.sha256,
            license=entry.license, source=entry.source,
        )
        verified.append((info, entry.resolved_path, loaded))
    _builtin_cache = verified
    return verified


def _find_builtin(emb_id: str) -> tuple[BuiltinEmbeddingInfo, Path, LoadedEmbedding]:
    if not isinstance(emb_id, str) or not emb_id:
        raise _invalid("Built-in embedding id must be a non-empty string")
    for info, resolved, loaded in _verified_builtins():
        if info.id == emb_id:
            return info, resolved, loaded
    raise ChelseaError(
        CHELSEA_ERR_NOT_FOUND,
        f"Unknown built-in embedding: {emb_id} (valid ids: {', '.join(BUILTIN_EMBEDDING_IDS)})",
    )


def list_builtin_embeddings() -> list[BuiltinEmbeddingInfo]:
    """List the seven built-in embeddings in catalog order.

    Pure Python over the bundled files (no native library needed);
    bundled data is fully verified (hashes included) on first use.
    """
    return [info for info, _, _ in _verified_builtins()]


def inspect_builtin_embedding(emb_id: str) -> BuiltinEmbeddingInfo:
    """Facts for one built-in embedding (values not returned)."""
    info, _, _ = _find_builtin(emb_id)
    return info


def load_builtin_embedding(emb_id: str) -> LoadedBuiltinEmbedding:
    """Load one built-in embedding's values (verified SHA-256 pin)."""
    info, _, loaded = _find_builtin(emb_id)
    return LoadedBuiltinEmbedding(
        id=info.id, values=loaded.values, dim=loaded.dim, bytes=loaded.bytes,
        sha256=loaded.sha256, license=info.license, source=info.source,
    )


def _builtin_registration_plan(handle: Any) -> str:
    if handle is None:
        raise _invalid("load_builtin_catalog requires a Chelsea handle")
    if callable(getattr(handle, "register_builtin_embedding", None)):
        return "builtin"
    if callable(getattr(handle, "register_embedding_file", None)):
        return "file"
    if callable(getattr(handle, "register_embedding", None)):
        return "values"
    raise _invalid(
        "load_builtin_catalog handle must expose register_builtin_embedding(), "
        "register_embedding_file() or register_embedding()"
    )


def load_builtin_catalog(
    handle: Any,
    *,
    overwrite: bool = False,
) -> list[BuiltinEmbeddingInfo]:
    """Register every built-in embedding on a sync ``handle``.

    Delegates per entry to ``handle.register_builtin_embedding``
    when present (native handles re-validate the embedded C++
    copy), else ``register_embedding_file``, else
    ``register_embedding(name, values, overwrite)``. All bundled
    files and hashes are verified before the first registration.
    Returns the per-entry facts (no values).
    """
    plan = _builtin_registration_plan(handle)
    verified = _verified_builtins()
    for info, resolved, loaded in verified:
        if plan == "builtin":
            handle.register_builtin_embedding(info.id, overwrite=overwrite)
        elif plan == "file":
            handle.register_embedding_file(
                info.id, str(resolved), sha256=info.sha256, overwrite=overwrite)
        else:
            handle.register_embedding(info.id, loaded.values, overwrite)
    return [info for info, _, _ in verified]


async def load_builtin_catalog_async(
    handle: Any,
    *,
    overwrite: bool = False,
) -> list[BuiltinEmbeddingInfo]:
    """Async variant of :func:`load_builtin_catalog` (awaitable registrations OK)."""
    plan = _builtin_registration_plan(handle)
    verified = _verified_builtins()
    for info, resolved, loaded in verified:
        if plan == "builtin":
            result = handle.register_builtin_embedding(info.id, overwrite=overwrite)
        elif plan == "file":
            result = handle.register_embedding_file(
                info.id, str(resolved), sha256=info.sha256, overwrite=overwrite)
        else:
            result = handle.register_embedding(info.id, loaded.values, overwrite)
        if inspect.isawaitable(result):
            await result
    return [info for info, _, _ in verified]
