"""An unhandled server error still answers with the cross-site header, so the browser shows a 500, not a CORS failure."""

from fastapi.testclient import TestClient

import main


def test_an_unhandled_error_is_a_500_the_app_can_read():
    @main.app.get("/__test_boom")
    def boom():
        raise RuntimeError("boom")

    try:
        client = TestClient(main.app, raise_server_exceptions=False)
        answer = client.get("/__test_boom", headers={"Origin": "https://app.playdeck.co"})
    finally:
        main.app.router.routes[:] = [r for r in main.app.router.routes if getattr(r, "path", "") != "/__test_boom"]

    assert answer.status_code == 500
    assert answer.headers.get("access-control-allow-origin") == "https://app.playdeck.co"
    assert answer.json() == {"detail": "Something went wrong on our side. Try again."}
