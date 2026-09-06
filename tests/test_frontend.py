"""Run the browser-side tests, if node is available.

The front end is a third of this project and had no tests at all. These do not
need a browser: they evaluate app.js under Node to catch load-order mistakes,
then exercise the pure helpers at their edges.
"""

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize(
    "suite",
    ["app.test.mjs", "init.test.mjs", "filter.test.mjs", "buses.test.mjs",
     "noise.test.mjs", "keywords.test.mjs"],
)
def test_the_browser_code_passes_its_own_checks(suite):
    result = subprocess.run(
        ["node", f"tests/frontend/{suite}"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr

