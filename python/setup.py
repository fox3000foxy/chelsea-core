"""Local platform-wheel helper (phase 8; nothing here is published).

The default build is still the pure ``py3-none-any`` wheel from
``pyproject.toml``. When native libraries have been staged under
``chelsea_core/_native/`` (see ``../scripts/stage-prebuild.sh``), set
``CHELSEA_WHEEL_PLAT_NAME`` (e.g. ``linux_x86_64``, ``macosx_14_0_arm64``,
``win_amd64``) to tag the wheel for that platform instead of ``none-any``:

    CHELSEA_WHEEL_PLAT_NAME=linux_x86_64 \
        /usr/bin/python3 -m pip wheel --no-build-isolation --no-deps -w DIST python/

The tagged wheel then bundles the staged libraries per the
``package-data`` entry in ``pyproject.toml``. Publishing any such wheel
remains gated on the license audit (../ROADMAP.md); this helper only
shapes a local artifact.
"""

import os

from setuptools import setup

_plat = os.environ.get("CHELSEA_WHEEL_PLAT_NAME", "").strip()
if _plat:
    from wheel.bdist_wheel import bdist_wheel

    class _PlatformWheel(bdist_wheel):
        def finalize_options(self):
            super().finalize_options()
            self.plat_name = _plat
            self.root_is_pure = False

        def get_tag(self):
            # ctypes-only package: py3-none-<plat> regardless of the
            # building interpreter (no compiled extension modules).
            return ("py3", "none", _plat)

    setup(cmdclass={"bdist_wheel": _PlatformWheel})
else:
    setup()
