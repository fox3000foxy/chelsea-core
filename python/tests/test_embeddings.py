"""Embedding catalog/loader tests (phase 7).

Model-free tests use synthetic fixtures generated in a temp dir plus
a fake registry handle. Native tests (``register_embedding_file``
against the real engine) are guarded by ``CHELSEA_TEST_MODELS`` like
``test_native.py``. No bundled/private assets are read; public CI
stays synthetic.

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
    ChelseaAudio,
    ChelseaError,
    inspect_embedding_file,
    load_embedding_catalog,
    load_embedding_catalog_async,
    load_embedding_file,
    parse_embedding_catalog,
    synthetic_embedding,
)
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
