"""The schema, and keeping an existing database usable when it grows."""

import sqlite3

from finddatbolig import db


def test_a_fresh_database_has_the_noise_column(tmp_path):
    conn = db.connect(tmp_path / "new.db")
    columns = {r[1] for r in conn.execute("PRAGMA table_info(listings)")}
    assert "noise_db" in columns
    assert {"rain_mm", "sea_m"} <= columns
    conn.close()


def test_a_column_added_since_appears_in_an_older_database(tmp_path):
    # CREATE TABLE IF NOT EXISTS leaves an existing table alone, so without
    # this every new column would mean rescraping seven thousand listings.
    path = tmp_path / "old.db"
    old = sqlite3.connect(path)
    old.execute(
        "CREATE TABLE listings (case_id TEXT PRIMARY KEY, lat REAL, lon REAL)"
    )
    old.execute("INSERT INTO listings VALUES ('keep-me', 55.7, 12.5)")
    old.commit()
    old.close()

    conn = db.connect(path)
    columns = {r[1] for r in conn.execute("PRAGMA table_info(listings)")}
    assert "noise_db" in columns
    assert "dist_motorway_m" in columns
    assert {"rain_mm", "sea_m"} <= columns
    # A digit in the name once kept a column out of every older database.
    assert {"commute_1_min", "commute_2_min"} <= columns
    # Migrating is adding columns, not starting again.
    assert conn.execute("SELECT COUNT(*) FROM listings").fetchone()[0] == 1
    conn.close()
