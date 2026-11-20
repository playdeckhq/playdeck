import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "contextaware"))

from DefaultTools import get_current_time  # noqa: E402


def test_time_is_given_in_the_zone_asked_for():
    answer = get_current_time("Asia/Calcutta")
    local = datetime.strptime(answer["local_time"], "%Y-%m-%d %H:%M:%S")
    utc = datetime.strptime(answer["utc_time"], "%Y-%m-%d %H:%M:%S")
    assert answer["time_zone"] == "Asia/Calcutta"
    assert local - utc == timedelta(hours=5, minutes=30)


def test_unknown_or_missing_zone_falls_back_to_utc():
    for zone in (None, "", "Mars/Olympus"):
        answer = get_current_time(zone)
        assert answer["time_zone"] == "UTC"
        assert answer["local_time"] == answer["utc_time"]


def test_date_matches_the_zone_not_the_server_clock():
    answer = get_current_time("Pacific/Kiritimati")
    expected = datetime.now(timezone(timedelta(hours=14))).strftime("%A %d %B %Y")
    assert answer["date"] == expected
