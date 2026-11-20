"""Without the service that reads public profiles, a link or handle is refused instead of left waiting."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

import api.linkedin
import api.twitter


@pytest.mark.parametrize(
    "call",
    [
        lambda bg: api.linkedin.trigger_scrape(background_tasks=bg, user={"id": "u1"}, force=False,
                                               profile_url="https://www.linkedin.com/in/dana", fast=False),
        lambda bg: api.twitter.trigger_scrape(background_tasks=bg, user={"id": "u1"}, handle="@dana"),
    ],
    ids=["linkedin", "x"],
)
def test_a_profile_read_is_refused_when_the_reader_is_off(call):
    background = MagicMock()
    with patch.object(api.linkedin.config, "APIFY_API_TOKEN", ""), \
         patch("api.linkedin._get_supabase") as linkedin_db, patch("api.twitter._get_supabase") as x_db:
        with pytest.raises(HTTPException) as caught:
            call(background)
    assert caught.value.status_code == 503
    background.add_task.assert_not_called()
    linkedin_db.assert_not_called()
    x_db.assert_not_called()


def test_x_reads_the_stored_handle_without_awaiting_the_database():
    # given a saved handle and the reader switched on
    sb = MagicMock()
    sb.table.return_value.select.return_value.eq.return_value.execute.return_value.data = [{"handle": "dana"}]
    background = MagicMock()
    with patch.object(api.twitter.config, "APIFY_API_TOKEN", "t"), patch("api.twitter._get_supabase", return_value=sb):
        result = api.twitter.trigger_scrape(background_tasks=background, user={"id": "u1"}, handle=None)
    # then the saved handle is read again
    assert result == {"status": "started", "source": "stored_handle"}
    background.add_task.assert_called_once()
