"""The commute scan, on a timetable small enough to work out by hand."""

import datetime as dt
import json
import math
import zipfile

import pytest

from finddatbolig import commute, distances

WORK = {"column": "commute_1_min", "journey": "commute_1_journey",
        "name": "Work", "address": "Work 1", "lat": 55.70, "lon": 12.50}
DAY = dt.date(2026, 10, 27)   # a Tuesday
T = commute.clock_s

# A far suburb, a station with two platforms 100 m apart, and the stop 300 m
# from work.
STOPS = {
    "A": (55.60, 12.30),
    "C1": (55.65, 12.40),
    "C2": (55.6509, 12.40),
    "D": (55.7027, 12.50),
}

# trip: service, line, GTFS route type, [(stop, time, pickup_type, drop_off_type)]
TRIPS = {
    # Into the station by 07:30...
    "in": ("daily", "C", "109", [("A", "07:00", 0, 0), ("C1", "07:30", 0, 0)]),
    # ...where the 07:33 is too tight a change, and the 07:40 is not.
    "tight": ("daily", "9A", "3", [("C2", "07:33", 0, 0), ("D", "08:00", 0, 0)]),
    "onward": ("daily", "150S", "3", [("C2", "07:40", 0, 0), ("D", "08:10", 0, 0)]),
    # Arrives after 08:30, so it is no use however late it leaves.
    "late": ("daily", "9A", "3", [("C2", "08:05", 0, 0), ("D", "08:40", 0, 0)]),
    # Would be the best way from A, but does not run on DAY.
    "weekends": ("sunday", "R", "2", [("A", "07:20", 0, 0), ("D", "08:00", 0, 0)]),
    # Would also be better, but sets nobody down at D.
    "no-alighting": ("daily", "R", "2", [("A", "07:25", 0, 0), ("D", "08:00", 0, 1)]),
}


def feed(path, stops=None, trips=None):
    STOPS_, TRIPS_ = stops or STOPS, trips or TRIPS
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("stops.txt", "stop_id,stop_name,stop_lat,stop_lon,location_type\n" + "".join(
            f"{s},{s} St. (Platform),{lat},{lon},0\n" for s, (lat, lon) in STOPS_.items()))
        zf.writestr("calendar.txt",
                    "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                    "daily,0,0,0,0,0,0,0,20261001,20261130\n"
                    "sunday,0,0,0,0,0,0,0,20261001,20261130\n")
        zf.writestr("calendar_dates.txt", "service_id,date,exception_type\n"
                    "daily,20261027,1\nsunday,20261101,1\n")
        zf.writestr("routes.txt", "route_id,route_short_name,route_type\n" + "".join(
            f"{trip},{line},{kind}\n" for trip, (_, line, kind, _) in TRIPS_.items()))
        zf.writestr("trips.txt", "route_id,service_id,trip_id\n" + "".join(
            f"{trip},{service},{trip}\n" for trip, (service, *_) in TRIPS_.items()))
        rows = []
        for trip, (*_, calls) in TRIPS_.items():
            for seq, (stop, time, pickup, dropoff) in enumerate(calls):
                rows.append(f"{trip},{time}:00,{time}:00,{stop},{seq},{pickup},{dropoff}\n")
        zf.writestr("stop_times.txt",
                    "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type\n"
                    + "".join(rows))
    return path


@pytest.fixture
def loaded(tmp_path):
    with zipfile.ZipFile(feed(tmp_path / "feed.zip")) as zf:
        f = commute.load(zf, DAY, T("08:30"))
    # One ride, then two: enough for the one change in this timetable.
    args = (f.stops, f.connections, commute.footpaths(f.stops),
            (WORK["lat"], WORK["lon"]), T("08:30"))
    hops = commute.latest_departures(*args, commute.latest_departures(*args))
    return f, hops


@pytest.fixture
def hops(loaded):
    return loaded[1]


def quickest(f, arrive_by="08:30"):
    return commute.fastest(f.stops, f.connections, commute.footpaths(f.stops),
                           (WORK["lat"], WORK["lon"]), T(arrive_by))


def table_for(tmp_path, stops, trips):
    """The table a home would be read from, for a timetable of its own."""
    with zipfile.ZipFile(feed(tmp_path / "f.zip", stops, trips)) as zf:
        f = commute.load(zf, DAY, T("08:30"))
    path = tmp_path / "commute.json"
    commute.write(path, DAY, *commute.table_rows(f, [quickest(f)]))
    payload = json.loads(path.read_text())
    payload["workplaces"] = [{"name": "Work", "lat": WORK["lat"], "lon": WORK["lon"]}]
    return commute.CommuteTable(payload)


# Two ways from S to work: a slow bus that leaves later, and a train that
# leaves five minutes earlier and is there 50 minutes sooner.
RACE_STOPS = {"S": (55.6, 12.3), "W1": (55.7004, 12.50), "W2": (55.7005, 12.5002)}


def test_the_fastest_journey_beats_the_one_that_leaves_latest(tmp_path):
    t = table_for(tmp_path, RACE_STOPS, {
        "slow": ("daily", "350S", "3", [("S", "07:00", 0, 0), ("W1", "08:25", 0, 0)]),
        "fast": ("daily", "RE", "2", [("S", "06:55", 0, 0), ("W2", "07:35", 0, 0)]),
    })
    j = t.journey(55.6, 12.3, WORK)
    assert [leg[1] for leg in j["legs"] if leg[0] == "ride"] == ["RE"]
    assert t.minutes(55.6, 12.3, WORK) < 50


def test_a_journey_arriving_before_the_window_is_not_offered(tmp_path):
    # The train is there at 07:05, more than an hour before 08:30: nobody
    # going to work for half past eight takes it.
    t = table_for(tmp_path, RACE_STOPS, {
        "slow": ("daily", "350S", "3", [("S", "07:00", 0, 0), ("W1", "08:25", 0, 0)]),
        "early": ("daily", "RE", "2", [("S", "06:25", 0, 0), ("W2", "07:05", 0, 0)]),
    })
    j = t.journey(55.6, 12.3, WORK)
    assert [leg[1] for leg in j["legs"] if leg[0] == "ride"] == ["350S"]


def test_when_two_journeys_take_as_long_the_one_with_fewer_changes_wins(tmp_path):
    stops = {**RACE_STOPS, "H": (55.65, 12.40)}
    t = table_for(tmp_path, stops, {
        "direct": ("daily", "RE", "2", [("S", "07:30", 0, 0), ("W1", "08:10", 0, 0)]),
        # Leaves later, but with the change it arrives later by as much.
        "first": ("daily", "A", "109", [("S", "07:40", 0, 0), ("H", "07:55", 0, 0)]),
        "second": ("daily", "B", "109", [("H", "07:59", 0, 0), ("W2", "08:20", 0, 0)]),
    })
    j = t.journey(55.6, 12.3, WORK)
    assert [leg[1] for leg in j["legs"] if leg[0] == "ride"] == ["RE"]


# A home with a bus stop at the door that runs to the station, and the
# station itself due north of it, near enough to walk.
HOME = (55.60, 12.30)


def feeder_table(tmp_path, station_m, bus_leaves="07:24"):
    stops = {
        "B": (HOME[0] + 0.0009, HOME[1]),               # 100 m north
        "S": (HOME[0] + station_m / 111_320, HOME[1]),
        "W2": (55.7005, 12.5002),
    }
    return table_for(tmp_path, stops, {
        "hop": ("daily", "21", "3", [("B", bus_leaves, 0, 0), ("S", "07:27", 0, 0)]),
        "train": ("daily", "C", "109", [("S", "07:30", 0, 0), ("W2", "08:10", 0, 0)]),
    })


def rides(j):
    return [leg[1] for leg in j["legs"] if leg[0] == "ride"]


def test_a_bus_hop_to_the_station_loses_to_the_walk_unless_it_saves_ten_minutes(tmp_path):
    # 700 m is an 11 minute walk along the streets; the bus leaves 4 later.
    near = feeder_table(tmp_path, 700)
    j = near.journey(*HOME, WORK)
    assert rides(j) == ["C"]
    assert [leg[0] for leg in j["legs"]][:2] == ["walk", "ride"]


def test_a_bus_hop_beats_cycling_to_the_station_when_quicker(tmp_path):
    # Both are one change - bike to train, bus to train - so time decides:
    # 2 km is 11 minutes on the bike, and the bus leaves 4 minutes later.
    far = feeder_table(tmp_path, 2000)
    assert rides(far.journey(*HOME, WORK)) == ["21", "C"]


def test_walking_distance_is_measured_along_the_streets(tmp_path):
    # 900 m as the crow flies is 1.17 km of streets: cycled, not walked.
    t = feeder_table(tmp_path, 900, bus_leaves="07:00")
    assert t.journey(*HOME, WORK)["legs"][0][0] == "bike"


def test_an_ordinary_bus_stop_is_still_walked_to_up_to_one_and_a_half_km(tmp_path):
    # 1.1 km of streets: past walking to a station, but a 21 can't be cycled to.
    stops = {"B": (HOME[0] + 850 / 111_320, HOME[1]), "W2": (55.7005, 12.5002)}
    t = table_for(tmp_path, stops, {
        "bus": ("daily", "21", "3", [("B", "07:20", 0, 0), ("W2", "08:10", 0, 0)]),
    })
    assert [leg[0] for leg in t.journey(*HOME, WORK)["legs"]] == ["walk", "ride", "walk"]


def test_a_station_beyond_walking_distance_is_cycled_to(tmp_path):
    # The bus to the station leaves too early to be worth it.
    t = feeder_table(tmp_path, 3000, bus_leaves="07:00")
    j = t.journey(*HOME, WORK)
    assert [leg[0] for leg in j["legs"]] == ["bike", "ride", "walk"]
    assert j["legs"][0][1] == round(commute.bike_s(3000))
    assert j["leave"] == T("07:30") - j["legs"][0][1]


def bus_2km_away(tmp_path, line):
    stops = {"B": (HOME[0] + 0.018, HOME[1]), "W2": (55.7005, 12.5002)}
    return table_for(tmp_path, stops, {
        "bus": ("daily", line, "3", [("B", "07:20", 0, 0), ("W2", "08:10", 0, 0)]),
    })


def test_a_bus_stop_beyond_walking_distance_is_not_cycled_to(tmp_path):
    assert bus_2km_away(tmp_path, "21").journey(*HOME, WORK) is None


@pytest.mark.parametrize("line", ["400S", "40E"])
def test_an_s_or_e_bus_beyond_walking_distance_is_cycled_to(tmp_path, line):
    j = bus_2km_away(tmp_path, line).journey(*HOME, WORK)
    assert [leg[0] for leg in j["legs"]] == ["bike", "ride", "walk"]


# From S: the RE straight there, or the A and B with a change at H.
CHANGE_STOPS = {**RACE_STOPS, "H": (55.65, 12.40)}


def change_or_not(tmp_path, b_arrives):
    return table_for(tmp_path, CHANGE_STOPS, {
        "direct": ("daily", "RE", "2", [("S", "07:30", 0, 0), ("W1", "08:15", 0, 0)]),
        "first": ("daily", "A", "109", [("S", "07:35", 0, 0), ("H", "07:50", 0, 0)]),
        "second": ("daily", "B", "109", [("H", "07:55", 0, 0), ("W2", b_arrives, 0, 0)]),
    })


def test_a_direct_journey_beats_one_with_a_change_that_saves_minutes(tmp_path):
    # The change is 8 minutes quicker: not worth a missed connection.
    t = change_or_not(tmp_path, "08:12")
    assert rides(t.journey(*RACE_STOPS["S"], WORK)) == ["RE"]


def test_a_change_is_taken_when_it_saves_more_than_ten_minutes(tmp_path):
    t = change_or_not(tmp_path, "08:05")      # 15 minutes quicker
    assert rides(t.journey(*RACE_STOPS["S"], WORK)) == ["A", "B"]


def test_cycling_the_whole_way_beats_cycling_to_a_one_stop_ride(tmp_path):
    """Lautrupbjerg from Ballerup: 9 minutes on the bike, a minute on the
    40E and a walk. Nobody gets off the bike for one stop."""
    home = (WORK["lat"] - 0.03, WORK["lon"])                  # 3.3 km south
    stops = {"B": (home[0] + 0.0225, home[1]), "W2": (55.7005, 12.5002)}
    t = table_for(tmp_path, stops, {
        "40E": ("daily", "40E", "3", [("B", "08:24", 0, 0), ("W2", "08:25", 0, 0)]),
    })
    j = t.journey(*home, WORK)
    assert [leg[0] for leg in j["legs"]] == ["bike"]
    assert j["arrive"] - j["leave"] == round(commute.bike_s(commute.distance_m(*home, WORK["lat"], WORK["lon"])))


def test_a_change_is_made_when_there_is_time_for_it(hops):
    # A at 07:00, into the station at 07:30, across to the 07:40.
    assert hops["A"][:5] == (T("07:00"), "in", "C1", T("07:30"), "C2")
    assert hops["C2"][:5] == (T("07:40"), "onward", "D", T("08:10"), None)


def test_a_trip_arriving_after_the_deadline_is_no_use(hops):
    assert hops["C2"].trip != "late"


def test_a_bus_is_left_at_the_stop_by_work_not_ridden_on_and_back(tmp_path):
    """The 40E from Herlev passes Lautrupbjerg at 08:10 on its way to a
    terminus, and the next one back calls at the other platform at 08:22.
    Both arrive in time; only one of them is a journey anyone would take."""
    stops = {
        "S": (55.75, 12.42),          # where the journey starts
        "P1": (55.7004, 12.50),       # by work, the outbound platform
        "B": (55.68, 12.48),          # the terminus, 2.5 km on
        "P2": (55.7005, 12.5002),     # by work, the platform back
    }
    trips = {
        "out": ("daily", "40E", "3",
                [("S", "08:00", 0, 0), ("P1", "08:10", 0, 0), ("B", "08:15", 0, 0)]),
        "back": ("daily", "40E", "3", [("B", "08:18", 0, 0), ("P2", "08:22", 0, 0)]),
    }
    with zipfile.ZipFile(feed(tmp_path / "f.zip", stops, trips)) as zf:
        f = commute.load(zf, DAY, T("08:30"))
    hops = commute.latest_departures(
        f.stops, f.connections, commute.footpaths(f.stops),
        (WORK["lat"], WORK["lon"]), T("08:30"))
    assert hops["S"].trip == "out"
    assert (hops["S"].exit, hops["S"].next) == ("P1", None)


def test_trips_not_running_that_day_and_stops_nobody_alights_at_are_ignored(hops):
    # Either would have let A leave later than 07:00.
    assert hops["A"].dep == T("07:00")


def test_the_destination_stop_is_not_a_place_you_board(hops):
    assert "D" not in hops


def test_the_running_services_come_from_calendar_dates(tmp_path):
    with zipfile.ZipFile(feed(tmp_path / "feed.zip")) as zf:
        assert commute.services_on(zf, DAY) == {"daily"}
        assert commute.services_on(zf, dt.date(2026, 11, 1)) == {"sunday"}


def test_the_day_read_is_the_next_tuesday_the_feed_covers():
    first, last = dt.date(2026, 10, 1), dt.date(2026, 11, 30)
    assert commute.typical_weekday(first, last, dt.date(2026, 10, 24)) == DAY
    assert commute.typical_weekday(first, last, DAY) == DAY
    with pytest.raises(ValueError):
        commute.typical_weekday(first, last, dt.date(2026, 12, 5))


def test_gtfs_times_past_midnight_stay_on_the_same_day():
    assert T("25:10:00") == 25 * 3600 + 600


# --- the journey a home is shown ---


@pytest.fixture
def table(loaded, tmp_path):
    f, _ = loaded
    path = tmp_path / "commute.json"
    commute.write(path, DAY, *commute.table_rows(f, [quickest(f)]))
    # Written for the configured workplaces; this timetable is for WORK.
    payload = json.loads(path.read_text())
    payload["workplaces"] = [{"name": "Work", "lat": WORK["lat"], "lon": WORK["lon"]}]
    path.write_text(json.dumps(payload))
    return commute.CommuteTable(payload)


def test_a_journey_is_spelled_out_leg_by_leg(table):
    # A home right by stop A.
    j = table.journey(55.6005, 12.30, WORK)
    kinds = [leg[0] for leg in j["legs"]]
    assert kinds == ["walk", "ride", "walk", "ride", "walk"]
    _, c, bus = j["legs"][0], j["legs"][1], j["legs"][3]
    assert c[1:6] == ["C", "s_train", "#f68b1f", "A St.", "C1 St."]
    assert (c[6], c[7]) == (T("07:00"), T("07:30"))
    assert bus[1:3] == ["150S", "bus"]
    assert (bus[6], bus[7]) == (T("07:40"), T("08:10"))


def test_every_leg_carries_the_points_the_map_draws_it_through(table):
    j = table.journey(55.6005, 12.30, WORK)
    walk_in, c, change, bus, walk_out = j["legs"]
    assert walk_in[2] == [[55.6005, 12.3], [55.6, 12.3]]
    assert c[8] == [[*STOPS["A"], "A St."], [*STOPS["C1"], "C1 St."]]
    # No shapes in this feed, so the map joins the stops.
    assert c[9] is None
    # The change is a walk across from one platform to the other...
    assert change[2] == [list(STOPS["C1"]), list(STOPS["C2"])]
    # ...and the last leg ends at the door.
    assert walk_out[2][-1] == [WORK["lat"], WORK["lon"]]


def test_the_minutes_run_from_leaving_home_to_arriving_at_work(table):
    j = table.journey(55.6005, 12.30, WORK)
    # Leaves a short walk before 07:00, arrives a 300 m walk after 08:10.
    assert T("06:58") < j["leave"] < T("07:00")
    assert T("08:10") < j["arrive"] < T("08:20")
    assert table.minutes(55.6005, 12.30, WORK) == math.ceil((j["arrive"] - j["leave"]) / 60)


def test_a_home_near_enough_walks_the_whole_way(table):
    j = table.journey(55.706, 12.50, WORK)      # 670 m north: 870 m of streets
    assert [leg[0] for leg in j["legs"]] == ["walk"]
    assert j["arrive"] - j["leave"] == pytest.approx(commute.walk_s(668), abs=5)


def test_a_home_with_no_stop_in_reach_has_no_journey(table):
    assert table.journey(55.50, 12.10, WORK) is None
    assert table.minutes(55.50, 12.10, WORK) is None


def test_a_table_built_for_another_address_gives_no_answer(table):
    assert table.journey(55.6005, 12.30, {**WORK, "lat": 55.80}) is None


def test_listings_are_given_their_commute_and_its_journey(conn, table, tmp_path):
    path = tmp_path / "commute.json"
    conn.executemany(
        "INSERT INTO listings (case_id, lat, lon) VALUES (?, ?, ?)",
        [("by-a", 55.6005, 12.30), ("nowhere", 55.45, 11.95)],
    )
    distances.update_all(conn, commute_path=path, workplaces=[WORK])

    got = {r[0]: r[1:] for r in conn.execute(
        "SELECT case_id, commute_1_min, commute_1_journey FROM listings")}
    minutes, journey = got["by-a"]
    j = json.loads(journey)
    assert minutes == math.ceil((j["arrive"] - j["leave"]) / 60)
    assert [leg[1] for leg in j["legs"] if leg[0] == "ride"] == ["C", "150S"]
    assert got["nowhere"] == (None, None)


def test_the_committed_table_matches_the_configured_workplaces():
    """A workplace moved in config without `fdb commute` being run again
    would quietly turn every time on the site into "not by 08:30"."""
    from finddatbolig.config import COMMUTE_PATH, WORKPLACES

    if not COMMUTE_PATH.exists():
        pytest.skip("fdb commute has not been run in this checkout")
    t = commute.CommuteTable.load(COMMUTE_PATH)
    assert all(t.slot(w) == i for i, w in enumerate(WORKPLACES))


# --- drawing rides along their route ---

# A road running due east along 55.70N, a point every 0.001 degrees (about
# 63 m), and stops at three places along it.
ROAD = [(55.70, 12.40 + i * 0.001) for i in range(101)]


def test_a_shape_is_cut_where_each_stop_is_on_it():
    calls = [(55.7002, 12.41), (55.6999, 12.45), (55.70, 12.50)]
    points, cuts = commute.cut_shape(ROAD, calls)
    assert [points[c] for c in cuts] == [[55.70, 12.41], [55.70, 12.45], [55.70, 12.50]]
    # A straight road simplifies to its stops and nothing between them.
    assert len(points) == 3


def test_a_route_out_and_back_is_cut_on_the_right_pass():
    # Out east to the end and back the same way: the stop at 12.45 is passed
    # twice, and the third stop is on the way back.
    out_and_back = ROAD + ROAD[::-1][1:]
    calls = [(55.70, 12.42), (55.70, 12.48), (55.70, 12.44)]
    points, cuts = commute.cut_shape(out_and_back, calls)
    assert cuts == sorted(cuts)
    assert [points[c] for c in cuts] == [[55.70, 12.42], [55.70, 12.48], [55.70, 12.44]]
    # The stretch from the second stop to the third turns at the end of the road.
    assert [55.70, 12.50] in points[cuts[1]:cuts[2] + 1]


def test_a_shape_that_misses_a_stop_is_not_used():
    assert commute.cut_shape(ROAD, [(55.70, 12.41), (55.72, 12.45)]) is None


def test_a_ride_follows_its_shape_between_the_stops_it_uses(loaded, tmp_path):
    f, hops = loaded
    # A bent road for the C line: A, then north-east round a corner to C1.
    corner = (55.60, 12.40)
    bend = [STOPS["A"], corner, STOPS["C1"]]
    f = f._replace(trip_shape={**f.trip_shape, "in": "bend"})
    path = tmp_path / "commute.json"
    commute.write(path, DAY, *commute.table_rows(f, [quickest(f)], {"bend": bend}))
    payload = json.loads(path.read_text())
    payload["workplaces"] = [{"name": "Work", "lat": WORK["lat"], "lon": WORK["lon"]}]
    j = commute.CommuteTable(payload).journey(55.6005, 12.30, WORK)
    c = j["legs"][1]
    assert c[9] == [list(STOPS["A"]), list(corner), list(STOPS["C1"])]


def test_staying_on_a_bus_that_runs_on_as_the_next_trip_is_one_ride():
    """The feed ends a trip at Granbakken and starts the next 334 there three
    minutes later: the same bus, which nobody gets off."""
    a = ["ride", "334", "bus", "#f5c400", "Slagslunde", "Granbakken", 100, 200,
         [[55.0, 12.0, "Slagslunde"], [55.1, 12.0, "Granbakken"]], [[55.0, 12.0], [55.1, 12.0]]]
    b = ["ride", "334", "bus", "#f5c400", "Granbakken", "Bistrup", 380, 500,
         [[55.1, 12.0, "Granbakken"], [55.2, 12.1, "Bistrup"]], [[55.1, 12.0], [55.2, 12.1]]]
    other = ["ride", "500S", "bus", "#f5c400", "Bistrup", "Birkerød", 600, 900,
             [[55.2, 12.1, "Bistrup"], [55.3, 12.1, "Birkerød"]], None]
    merged = commute.stay_on([["walk", 60, []], a, b, other])
    assert [leg[1] for leg in merged] == [60, "334", "500S"]
    ride = merged[1]
    assert (ride[4], ride[5], ride[6], ride[7]) == ("Slagslunde", "Bistrup", 100, 500)
    assert [s[2] for s in ride[8]] == ["Slagslunde", "Granbakken", "Bistrup"]
    assert ride[9] == [[55.0, 12.0], [55.1, 12.0], [55.2, 12.1]]


def test_a_change_between_two_buses_of_one_line_at_different_stops_stays_a_change():
    a = ["ride", "40E", "bus", "#f5c400", "X", "Borupvang", 100, 200, [], None]
    b = ["ride", "40E", "bus", "#f5c400", "Lautrupbjerg", "Y", 300, 400, [], None]
    assert len(commute.stay_on([a, b])) == 2
