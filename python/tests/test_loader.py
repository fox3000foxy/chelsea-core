"""Model-free tests for the phase-8 platform-aware library discovery.

No native library is loaded here: the tests exercise the pure path
helpers in ``chelsea_core._core`` (host tag, filenames, candidate
ordering) against this host's platform. Cross-platform directory
selection is covered by construction (candidates are filtered to the
host tag) plus the Linux host assertions below.
"""

import os
import sys
import unittest

from chelsea_core._core import (
    _candidate_libraries,
    _library_filenames,
    _platform_tag,
    _prebuild_candidate,
)


class TestPlatformTag(unittest.TestCase):
    def test_tag_shape(self):
        tag = _platform_tag()
        plat, _, arch = tag.partition("-")
        self.assertIn(plat, ("linux", "darwin", "win32"))
        self.assertIn(arch, ("x64", "arm64"))

    def test_tag_matches_host(self):
        tag = _platform_tag()
        if sys.platform.startswith("linux"):
            self.assertTrue(tag.startswith("linux-"))
        elif sys.platform == "darwin":
            self.assertTrue(tag.startswith("darwin-"))
        elif sys.platform.startswith("win"):
            self.assertTrue(tag.startswith("win32-"))

    def test_library_filenames_per_platform(self):
        names = _library_filenames()
        if sys.platform.startswith("win"):
            self.assertEqual(names, ["chelsea.dll"])
        elif sys.platform == "darwin":
            self.assertEqual(names, ["libchelsea.dylib"])
        else:
            self.assertEqual(names[0], "libchelsea.so.2")
            self.assertIn("libchelsea.so", names)


class TestCandidates(unittest.TestCase):
    def test_env_override_first(self):
        prev = os.environ.get("CHELSEA_LIB")
        try:
            os.environ["CHELSEA_LIB"] = "/explicit/libchelsea.so.2"
            cands = _candidate_libraries()
            self.assertEqual(cands[0], "/explicit/libchelsea.so.2")
        finally:
            if prev is None:
                os.environ.pop("CHELSEA_LIB", None)
            else:
                os.environ["CHELSEA_LIB"] = prev

    def test_native_dir_before_prebuilds(self):
        cands = _candidate_libraries()
        native_idx = next(
            (i for i, c in enumerate(cands) if "_native" in c.replace(os.sep, "/")),
            None,
        )
        prebuild_idx = next(
            (i for i, c in enumerate(cands) if "/prebuilds/" in c.replace(os.sep, "/")),
            None,
        )
        self.assertIsNotNone(native_idx)
        if prebuild_idx is not None:
            self.assertLess(native_idx, prebuild_idx)

    def test_only_host_prebuild_dirs(self):
        # Candidates under a prebuilds/ tree must belong to this host's
        # tag (a multi-platform staging tree is safe on any host).
        tag = _platform_tag()
        allowed = {tag}
        if tag.startswith("linux-"):
            allowed.add(f"{tag}-glibc")
            allowed.add(f"{tag}-musl")
        for cand in _candidate_libraries():
            parts = cand.replace("\\", "/").split("/prebuilds/")
            if len(parts) == 2:
                dirname = parts[1].split("/")[0]
                self.assertIn(dirname, allowed, cand)

    def test_prebuild_candidate_is_existing_file_or_none(self):
        cand = _prebuild_candidate()
        if cand is not None:
            self.assertTrue(os.path.isfile(cand), cand)


if __name__ == "__main__":
    unittest.main()
