"""
Open-web search and page reading for the persona, through Parallel (parallel.ai).

Two tools: `search_web` finds pages for a question, `read_web_page` reads pages the owner names. Both return short
excerpts with their address, so the persona can say where a fact came from. Only the owner's own persona has them:
neither is on the list of tools other agents may use (see EXTERNAL_DEFAULT_ALLOWED in agent/orchestrator.py).
"""

import logging

import httpx

import config

logger = logging.getLogger(__name__)

_API = "https://api.parallel.ai/v1"
# A search answers in about 3 seconds in its default mode; a page read can take longer on a slow site.
_TIMEOUT_SECONDS = 30.0
# Each excerpt is cut so a handful of results stays well inside one model turn.
_MAX_PAGE_AGE_SECONDS = 3600
_EXCERPT_CHARS = 1200
_MAX_URLS = 5

_OFF = {
    "success": False,
    "error": "Web search is not switched on",
    "error_message": "This server has no web search set up.",
    "hint": "Answer from what you know and say that you could not look it up.",
}


def _post(path: str, body: dict) -> dict:
    response = httpx.post(
        f"{_API}/{path}",
        json=body,
        headers={"x-api-key": config.PARALLEL_API_KEY},
        timeout=_TIMEOUT_SECONDS,
    )
    response.raise_for_status()
    return response.json()


def _failed(operation: str, error: Exception) -> dict:
    # The status only: an error body can quote the owner's query back.
    status = error.response.status_code if isinstance(error, httpx.HTTPStatusError) else type(error).__name__
    logger.warning("[web] %s failed: %s", operation, status)
    return {
        "success": False,
        "error": f"Could not {operation}",
        "error_message": "The web search service did not answer.",
        "hint": "Say you could not look it up right now. Do not retry in the same turn.",
    }


def _as_list(value: list | str) -> list[str]:
    # The tool layer describes a bare `list`; a model sometimes still sends one string.
    items = [value] if isinstance(value, str) else list(value or [])
    return [str(item).strip() for item in items if str(item).strip()]


def _cut(excerpts: list | None) -> str:
    return "\n".join(excerpts or [])[:_EXCERPT_CHARS]


def search_web(objective: str, queries: list, max_results: int = 5) -> dict:
    """
    Search the open web and return the best pages, each with a short excerpt and its address.

    Use this for anything outside the owner's own apps and the Playdeck network: news, a company, a public
    person's role, a product, an event, facts to check before a meeting. Cite the address of anything you use.
    Do not use it for the owner's own mail, calendar or files, or to find Playdeck personas.

    Args:
        objective: The question, in a full sentence with its context, e.g. "Who leads product at Acme and what
            did they ship this year?"
        queries: One to three short keyword searches, 3 to 6 words each, e.g. ["Acme head of product", "Acme
            launch 2026"].
        max_results: Pages to return, 1 to 10 (default 5).
    """
    if not config.PARALLEL_API_KEY:
        return _OFF
    searches = _as_list(queries)[:3] or [objective[:80]]
    try:
        answer = _post(
            "search",
            {
                "objective": objective,
                "search_queries": searches,
                "advanced_settings": {"max_results": max(1, min(int(max_results), 10))},
            },
        )
    except (httpx.HTTPError, ValueError) as error:
        return _failed("search the web", error)
    results = [
        {
            "title": r.get("title") or "",
            "url": r.get("url") or "",
            "published": r.get("publish_date"),
            "excerpt": _cut(r.get("excerpts")),
        }
        for r in answer.get("results") or []
    ]
    return {"success": True, "results": results}


def read_web_page(urls: list, objective: str = "") -> dict:
    """
    Read public web pages the owner gave you, or pages a search found, and return what they say.

    Use this when the owner shares a link ("what does this page say", "summarise this article"), or to read a
    page from `search_web` more closely. Public pages only: pages behind a sign-in come back as errors.

    Args:
        urls: Up to 5 full addresses starting with http:// or https://.
        objective: What to look for on the pages, e.g. "the pricing and the free plan". Empty returns the main
            points.
    """
    if not config.PARALLEL_API_KEY:
        return _OFF
    addresses = [u for u in _as_list(urls) if u.lower().startswith(("http://", "https://"))][:_MAX_URLS]
    if not addresses:
        return {
            "success": False,
            "error": "No web address to read",
            "error_message": "None of the addresses started with http:// or https://.",
            "hint": "Ask the owner for the full link.",
        }
    body: dict = {
        "urls": addresses,
        "advanced_settings": {
            "excerpt_settings": {"max_chars_per_result": _EXCERPT_CHARS},
            # Without a freshness limit Parallel may answer from an old copy: on 21 Nov 2026 it returned the site that
            # held playdeck.co before ours.
            "fetch_policy": {"max_age_seconds": _MAX_PAGE_AGE_SECONDS},
        },
    }
    if objective.strip():
        body["objective"] = objective.strip()
    try:
        answer = _post("extract", body)
    except (httpx.HTTPError, ValueError) as error:
        return _failed("read the page", error)
    pages = [
        {"title": r.get("title") or "", "url": r.get("url") or "", "excerpt": _cut(r.get("excerpts"))}
        for r in answer.get("results") or []
    ]
    unreadable = [e.get("url") for e in answer.get("errors") or [] if e.get("url")]
    return {"success": True, "pages": pages, "unreadable": unreadable}
