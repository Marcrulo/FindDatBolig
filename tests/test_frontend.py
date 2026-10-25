"""Run the browser-side tests, if node is available.

The front end is a third of this project and had no tests at all. These do not
need a browser: they evaluate app.js under Node to catch load-order mistakes,
then exercise the pure helpers at their edges.
"""

import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "src/finddatbolig/static"


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize(
    "suite",
    ["app.test.mjs", "init.test.mjs", "filter.test.mjs",
     "noise.test.mjs", "flood.test.mjs", "keywords.test.mjs",
     "favorites.test.mjs", "commute.test.mjs", "views.test.mjs",
         "commute-filter.test.mjs"],
)
def test_the_browser_code_passes_its_own_checks(suite):
    result = subprocess.run(
        ["node", f"tests/frontend/{suite}"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_the_stylesheet_lets_the_script_hide_things():
    """`el.hidden = true` is how the front end puts a dozen things away, and it
    works only as long as nothing outranks the browser's own
    `[hidden] { display: none }`. Any author rule naming a display outranks it,
    so every flex container the script hides stayed on screen - invisible while
    empty, which is why it went unseen until one of them grew a dashed border.

    The fix is one global rule. This test is here because the failure is silent
    in every other test we have: the stub DOM has no stylesheet, so the script
    can go on believing it hid something for as long as it likes."""
    css = (STATIC / "app.css").read_text(encoding="utf-8")
    js = (STATIC / "app.js").read_text(encoding="utf-8")

    # Worth having only while the script actually hides things this way.
    assert ".hidden = " in js or ".hidden =" in js

    neutralised = re.search(
        r"\[hidden\]\s*\{[^}]*display:\s*none\s*!important", css
    )
    assert neutralised, "nothing stops an author display rule un-hiding things"
