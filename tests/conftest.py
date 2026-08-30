import json
import sqlite3
from pathlib import Path

import pytest

from finddatbolig.db import SCHEMA

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture
def conn() -> sqlite3.Connection:
    # check_same_thread: the FastAPI test client serves requests on
    # another thread, and this one connection is shared with it.
    c = sqlite3.connect(":memory:", check_same_thread=False)
    c.row_factory = sqlite3.Row
    c.executescript(SCHEMA)
    yield c
    c.close()


@pytest.fixture
def sample_case() -> dict:
    return json.loads((FIXTURES / "case.json").read_text(encoding="utf-8"))
