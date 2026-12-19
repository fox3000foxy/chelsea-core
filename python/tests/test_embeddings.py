"""Embedding catalog/loader tests (phase 7) + built-in tests (phase 9).

Model-free custom-catalog tests use synthetic fixtures plus a fake
registry handle. The phase-9 built-in tests read the seven
allowlisted bundled embeddings (the only real voice assets shipped;
pins from the original public Voracle catalog). Native tests
(``register_embedding_file`` / ``register_builtin_embedding``) are
guarded by ``CHELSEA_TEST_MODELS`` like ``test_native.py``. Private
assets (Fortune, Beatrice weights) are never read here.

Run model-free::

    PYTHONPATH=python python3 -m unittest tests.test_embeddings -v
"""

from __future__ import annotations

import hashlib
import json
import os
import struct
import tempfile
import unittest
from array import array
from pathlib import Path

from chelsea_core import (
    BUILTIN_EMBEDDING_IDS,
    ChelseaAudio,
    ChelseaError,
    inspect_builtin_embedding,
    inspect_embedding_file,
    list_builtin_embeddings,
    load_builtin_catalog,
    load_builtin_catalog_async,
    load_builtin_embedding,
    load_embedding_catalog,
    load_embedding_catalog_async,
    load_embedding_file,
    parse_embedding_catalog,
    synthetic_embedding,
)

#: Phase-9 built-in pins (original public Voracle catalog voices.json).
BUILTIN_PINS = {
    "skye": "3542dfa239d636b47fab72588c73f705007eb4b556d9a2ff58b7508440b9e4ad",
    "sebastien": "6ae6f8c21c9426bf9c407017e7e2345d3789b4e1d67add40dda0522512b0f044",
    "axel": "be09c53c489fd6ee6bfe0cfb8c5b6e6b23459110dd52a2b389343eeb791c7014",
    "harper": "59ab78fd0bfe2e1f7e93cd569bb426739b9c4ea3c796df6ae856d046fd555ec4",
    "quinn": "93f90df4aebaa9390e728a5c51c2d4b89b5cc3c0e954780e4a1f7a7aa75b7050",
    "justus": "74a70c9539b2a199339bcb2e0cbc8b9f0547ef46985fe62acfc3ee3ad3f8d466",
    "solara": "c4cb9f792f600f9176f079e4acad44fce7eba629f29997f2802075c0a9fac3b5",
}
from chelsea_core._core import _prebuild_candidate

MODELS = os.environ.get("CHELSEA_TEST_MODELS")
HAVE_MODELS = bool(MODELS and os.path.isdir(MODELS))
HAVE_LIB = bool(os.environ.get("CHELSEA_LIB") or _prebuild_candidate())
SKIP = not (HAVE_MODELS and HAVE_LIB)
SKIP_REASON = "set CHELSEA_TEST_MODELS to a staged public models dir (and CHELSEA_LIB if needed)"


def synthetic_values() -> array:
    return array("f", [i * 0.001 - 0.128 for i in range(256)])


def assert_exact_equal(actual, expected, label: str = "exact") -> None:
    """Bit-exact equality with bounded first-mismatch diagnostics."""
    if len(actual) != len(expected):
        raise AssertionError(f"{label}: length mismatch (actual {len(actual)}, expected {len(expected)})")
    for i in range(len(actual)):
        if struct.pack("<f", float(actual[i])) != struct.pack("<f", float(expected[i])):
            raise AssertionError(f"{label}: first mismatch at index {i} (actual {actual[i]!r}, expected {expected[i]!r})")


def write_fixtures(dir_path: Path) -> tuple[array, Path, Path]:
    values = synthetic_values()
    f32 = dir_path / "synthetic.f32"
    f32.write_bytes(values.tobytes())
    header = "{'descr': '<f4', 'fortran_order': False, 'shape': (256,), }"
    while (len(header) + 10) % 64 != 0:
        header += " "
    header += "\n"
    npy = dir_path / "synthetic.npy"
    prefix = b"\x93NUMPY\x01\x00" + struct.pack("<H", len(header))
    npy.write_bytes(prefix + header.encode("latin1") + values.tobytes())
    return values, f32, npy


class FakeHandle:
    """Duck-typed sync handle exposing only register_embedding."""

    def __init__(self) -> None:
        self.registered: dict[str, array] = {}

    def register_embedding(self, name, values, overwrite=False) -> None:
        if name in self.registered and not overwrite:
            raise ChelseaError(-4, f"Embedding already registered: {name}")
        self.registered[name] = values


class TestPureLoad(unittest.TestCase):
    def test_f32_and_npy_agree_and_sha_matches(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            values, f32, npy = write_fixtures(Path(td))
            from_f32 = load_embedding_file(f32)
            from_npy = load_embedding_file(npy)
            assert_exact_equal(from_f32.values, values, "f32 values")
            assert_exact_equal(from_npy.values, values, "npy values")
            expected = hashlib.sha256(f32.read_bytes()).hexdigest()
            self.assertEqual(from_f32.sha256, expected)
            info = inspect_embedding_file(f32)
            self.assertEqual((info.dim, info.bytes, info.sha256), (256, 1024, expected))

    def test_rejects_nan_wrong_dim_bad_extension_missing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            values, _, _ = write_fixtures(root)
            nan = array("f", values)
            nan[3] = float("nan")
            (root / "nan.f32").write_bytes(nan.tobytes())
            (root / "short.f32").write_bytes(array("f", [0.0] * 255).tobytes())
            (root / "x.bin").write_bytes(values.tobytes())
            for name in ("nan.f32", "short.f32", "x.bin", "missing.f32"):
                with self.assertRaises(ChelseaError) as cm:
                    load_embedding_file(root / name)
                self.assertEqual(cm.exception.code, -1, name)


class TestCatalogParse(unittest.TestCase):
    BASE = {"id": "synthetic", "file": "synthetic.f32", "engine": "meanvc2", "dim": 256}

    def parse(self, doc):
        return parse_embedding_catalog(doc, "/tmp")

    def test_rejects_beatrice_traversal_dup_bad_sha_dim_schema(self) -> None:
        def manifest(**over):
            entry = dict(self.BASE)
            entry.update(over)
            return {"schema_version": 1, "embeddings": [entry]}

        cases = [
            manifest(engine="beatrice"),
            manifest(file="../secret.f32"),
            manifest(sha256="ZZZ"),
            manifest(dim=128),
            {"schema_version": 2, "embeddings": [self.BASE]},
            {"schema_version": 1, "embeddings": [self.BASE, self.BASE]},
        ]
        for doc in cases:
            with self.assertRaises(ChelseaError) as cm:
                self.parse(doc)
            self.assertEqual(cm.exception.code, -1, str(doc)[:80])


class TestCatalogLoad(unittest.TestCase):
    def write_catalog(self, root: Path, entries) -> Path:
        catalog = root / "catalog.json"
        catalog.write_text(json.dumps({"schema_version": 1, "embeddings": entries}), encoding="utf-8")
        return catalog

    def test_registers_all_via_fake_handle(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            values, f32, _npy = write_fixtures(root)
            sha = inspect_embedding_file(f32).sha256
            catalog = self.write_catalog(root, [
                {"id": "synthetic", "file": "synthetic.f32", "engine": "meanvc2",
                 "dim": 256, "sha256": sha, "license": "synthetic test fixture"},
                {"id": "synthetic-npy", "file": "synthetic.npy", "engine": "meanvc2", "dim": 256},
            ])
            fake = FakeHandle()
            summary = load_embedding_catalog(fake, catalog)
            self.assertEqual([s.id for s in summary], ["synthetic", "synthetic-npy"])
            self.assertEqual(summary[0].sha256, sha)
            self.assertEqual(summary[0].license, "synthetic test fixture")
            assert_exact_equal(fake.registered["synthetic"], values, "catalog f32")
            assert_exact_equal(fake.registered["synthetic-npy"], values, "catalog npy")

    def test_validates_everything_before_registering_anything(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            write_fixtures(root)
            catalog = self.write_catalog(root, [
                {"id": "good", "file": "synthetic.f32", "engine": "meanvc2", "dim": 256},
                {"id": "bad", "file": "synthetic.f32", "engine": "meanvc2",
                 "dim": 256, "sha256": "0" * 64},
            ])
            fake = FakeHandle()
            with self.assertRaises(ChelseaError) as cm:
                load_embedding_catalog(fake, catalog)
            self.assertEqual(cm.exception.code, -1)
            self.assertEqual(len(fake.registered), 0)

    def test_async_variant_with_fake_handle(self) -> None:
        import asyncio

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            write_fixtures(root)
            catalog = self.write_catalog(root, [
                {"id": "synthetic", "file": "synthetic.f32", "engine": "meanvc2", "dim": 256},
            ])
            fake = FakeHandle()
            summary = asyncio.run(load_embedding_catalog_async(fake, catalog))
            self.assertEqual([s.id for s in summary], ["synthetic"])
            self.assertIn("synthetic", fake.registered)


class TestBuiltins(unittest.TestCase):
    def test_list_exactly_seven_pinned_in_catalog_order(self) -> None:
        infos = list_builtin_embeddings()
        self.assertEqual([i.id for i in infos], list(BUILTIN_EMBEDDING_IDS))
        self.assertEqual(list(BUILTIN_PINS), list(BUILTIN_EMBEDDING_IDS))
        for info in infos:
            self.assertEqual(info.file, f"{info.id}.f32", info.id)
            self.assertEqual(info.engine, "meanvc2", info.id)
            self.assertEqual((info.dim, info.bytes), (256, 1024), info.id)
            self.assertEqual(info.sha256, BUILTIN_PINS[info.id], info.id)
            self.assertIn("owner", info.license or "", info.id)
            self.assertIn("Voracle", info.source or "", info.id)

    def test_load_and_inspect_hash_to_pins_and_are_finite(self) -> None:
        import math

        for emb_id, pin in BUILTIN_PINS.items():
            info = inspect_builtin_embedding(emb_id)
            self.assertEqual((info.id, info.dim, info.bytes, info.sha256),
                             (emb_id, 256, 1024, pin), emb_id)
            loaded = load_builtin_embedding(emb_id)
            self.assertEqual(len(loaded.values), 256, emb_id)
            self.assertTrue(all(math.isfinite(v) for v in loaded.values), emb_id)
            digest = hashlib.sha256(loaded.values.tobytes()).hexdigest()
            self.assertEqual(digest, pin, emb_id)

    def test_unknown_and_excluded_ids_rejected(self) -> None:
        for bad in ("fortune", "flamingo", "beatrice", "jessica"):
            with self.assertRaises(ChelseaError) as cm:
                load_builtin_embedding(bad)
            self.assertEqual(cm.exception.code, -3, bad)
        with self.assertRaises(ChelseaError) as cm:
            load_builtin_embedding("")
        self.assertEqual(cm.exception.code, -1)

    def test_load_builtin_catalog_registers_all_via_fake_handle(self) -> None:
        fake = FakeHandle()
        summary = load_builtin_catalog(fake)
        self.assertEqual([s.id for s in summary], list(BUILTIN_EMBEDDING_IDS))
        for emb_id in BUILTIN_EMBEDDING_IDS:
            assert_exact_equal(
                fake.registered[emb_id], load_builtin_embedding(emb_id).values,
                f"builtin {emb_id}")
        fake2 = FakeHandle()
        load_builtin_catalog(fake2)
        with self.assertRaises(ChelseaError) as cm:
            load_builtin_catalog(fake2)
        self.assertEqual(cm.exception.code, -4)

    def test_load_builtin_catalog_async_with_fake_handle(self) -> None:
        import asyncio

        fake = FakeHandle()
        summary = asyncio.run(load_builtin_catalog_async(fake))
        self.assertEqual([s.id for s in summary], list(BUILTIN_EMBEDDING_IDS))
        self.assertEqual(len(fake.registered), 7)


@unittest.skipIf(SKIP, SKIP_REASON)
class TestNativeBuiltins(unittest.TestCase):
    def test_register_get_select_process_each_of_seven(self) -> None:
        import math

        eng = ChelseaAudio(MODELS, synthetic_embedding())
        try:
            for emb_id in BUILTIN_EMBEDDING_IDS:
                eng.register_builtin_embedding(emb_id)
                self.assertTrue(eng.embedding_exists(emb_id), emb_id)
                assert_exact_equal(
                    eng.get_embedding(emb_id),
                    load_builtin_embedding(emb_id).values,
                    f"native builtin {emb_id}")
                eng.select_embedding(emb_id)
                out = eng.process([0.0] * 960)
                self.assertTrue(
                    all(math.isfinite(v) for v in out),
                    f"{emb_id}: finite output")
            self.assertEqual(eng.embedding_count(), 7)
            with self.assertRaises(ChelseaError) as cm:
                eng.register_builtin_embedding("skye")
            self.assertEqual(cm.exception.code, -4)
            with self.assertRaises(ChelseaError) as cm:
                eng.register_builtin_embedding("fortune")
            self.assertEqual(cm.exception.code, -3)
            self.assertFalse(eng.embedding_exists("fortune"))
        finally:
            eng.close()

    def test_load_builtin_catalog_native_and_async_handle(self) -> None:
        import asyncio
        from chelsea_core import AsyncChelseaHandle

        eng = ChelseaAudio(MODELS, synthetic_embedding())
        try:
            summary = load_builtin_catalog(eng)
            self.assertEqual([s.id for s in summary], list(BUILTIN_EMBEDDING_IDS))
            self.assertEqual(eng.embedding_count(), 7)
        finally:
            eng.close()

        async def run_async() -> None:
            async_eng = AsyncChelseaHandle(
                ChelseaAudio(MODELS, synthetic_embedding()))
            try:
                await async_eng.register_builtin_embedding("skye")
                summary = await load_builtin_catalog_async(async_eng, overwrite=True)
                self.assertEqual([s.id for s in summary], list(BUILTIN_EMBEDDING_IDS))
            finally:
                await async_eng.close()

        asyncio.run(run_async())


@unittest.skipIf(SKIP, SKIP_REASON)
class TestNativeEmbeddingFile(unittest.TestCase):
    def test_register_embedding_file_and_catalog(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            values, f32, _npy = write_fixtures(root)
            sha = inspect_embedding_file(f32).sha256
            eng = ChelseaAudio(MODELS, synthetic_embedding())
            try:
                eng.register_embedding_file("synthetic", f32, sha256=sha)
                self.assertTrue(eng.embedding_exists("synthetic"))
                assert_exact_equal(eng.get_embedding("synthetic"), values, "native values")
                with self.assertRaises(ChelseaError) as cm:
                    eng.register_embedding_file("synthetic", f32, sha256=sha)
                self.assertEqual(cm.exception.code, -4)
                with self.assertRaises(ChelseaError) as cm:
                    eng.register_embedding_file("bad-pin", f32, sha256="0" * 64)
                self.assertEqual(cm.exception.code, -1)
                self.assertFalse(eng.embedding_exists("bad-pin"))
                catalog = root / "catalog.json"
                catalog.write_text(json.dumps({"schema_version": 1, "embeddings": [
                    {"id": "synthetic", "file": "synthetic.f32", "engine": "meanvc2",
                     "dim": 256, "sha256": sha},
                ]}), encoding="utf-8")
                summary = load_embedding_catalog(eng, catalog, overwrite=True)
                self.assertEqual([s.id for s in summary], ["synthetic"])
                eng.select_embedding("synthetic")
                out = eng.process([0.0] * 960)
                self.assertTrue(all(struct.pack("<f", v) == struct.pack("<f", v) for v in out[:1]))
                for i, v in enumerate(out):
                    self.assertTrue(v == v and abs(v) != float("inf"), f"finite output at {i}")
            finally:
                eng.close()


if __name__ == "__main__":
    unittest.main()
