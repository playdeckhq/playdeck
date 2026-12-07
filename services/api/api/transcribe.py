"""
Voice → text for the web composer.

The composer records audio with MediaRecorder and POSTs the blob here. Two backends can read it:

- Groq's OpenAI-compatible `/audio/transcriptions` (Whisper large v3 turbo), when GROQ_API_KEY is set.
- Otherwise the account behind CUSTOM_LLM_BASE_URL, when that is a Workers AI OpenAI-compatible base
  (`.../accounts/<id>/ai/v1`) or the API Worker's own model relay (`https://<host>/model-relay/ai/v1`, see
  infra/cloudflare/src/model-relay.ts). Either serves Whisper large v3 turbo on its `/ai/run` route, so a
  server that already answers chat can read voice notes with no second key.

Neither backend is ever named to the person; a failure is logged with the backend's own answer.
"""

from __future__ import annotations

import base64
import logging
import re

import httpx
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile

import config
from api.auth import get_current_user

logger = logging.getLogger(__name__)
router = APIRouter()

# Browsers ship audio as webm/opus on Chrome, mp4/aac on Safari; both backends take either as is. The cap
# keeps a stuck "stop" button from drowning the backend in a giant blob.
MAX_AUDIO_BYTES = 25 * 1024 * 1024  # 25 MB, OpenAI's Whisper limit

# Matches a Workers AI OpenAI-compatible base URL, or the API Worker's model relay that answers the same paths, and
# keeps everything up to `/ai`, so `/run/<model>` can be appended:
#   https://api.cloudflare.com/client/v4/accounts/<32 hex>/ai/v1
#   https://<host>/model-relay/ai/v1
_WORKERS_AI_BASE = re.compile(
    r"^(https://(?:api\.cloudflare\.com/client/v4/accounts/[0-9a-f]{32}|[a-z0-9.-]+/model-relay)/ai)/v1/?$"
)
WORKERS_AI_SPEECH_MODEL = "@cf/openai/whisper-large-v3-turbo"

_UNREADABLE = "The recording could not be read. Try again."


def _workers_ai_run_url() -> str | None:
    match = _WORKERS_AI_BASE.match(config.CUSTOM_LLM_BASE_URL or "")
    if not match or not config.CUSTOM_LLM_API_KEY:
        return None
    return f"{match.group(1)}/run/{WORKERS_AI_SPEECH_MODEL}"


async def _read_with_groq(client: httpx.AsyncClient, name: str, data: bytes, content_type: str) -> str:
    resp = await client.post(
        "https://api.groq.com/openai/v1/audio/transcriptions",
        headers={"Authorization": f"Bearer {config.GROQ_API_KEY}"},
        files={"file": (name, data, content_type)},
        data={"model": config.GROQ_WHISPER_MODEL, "response_format": "json", "temperature": "0"},
    )
    if resp.status_code >= 400:
        logger.warning("Transcription returned %s: %s", resp.status_code, resp.text[:500])
        raise HTTPException(status_code=502, detail=_UNREADABLE)
    return ((resp.json() or {}).get("text") or "").strip()


async def _read_with_workers_ai(client: httpx.AsyncClient, run_url: str, data: bytes) -> str:
    # This model takes the recording as one base64 string, not as a multipart file.
    resp = await client.post(
        run_url,
        headers={"Authorization": f"Bearer {config.CUSTOM_LLM_API_KEY}"},
        json={"audio": base64.b64encode(data).decode("ascii")},
    )
    body = resp.json() if resp.headers.get("content-type", "").startswith("application/json") else {}
    if resp.status_code >= 400 or not body.get("success", False):
        logger.warning("Transcription returned %s: %s", resp.status_code, str(body.get("errors") or resp.text)[:500])
        raise HTTPException(status_code=502, detail=_UNREADABLE)
    return ((body.get("result") or {}).get("text") or "").strip()


@router.post("/")
async def transcribe(
    file: UploadFile = File(...),
    _user: dict = Depends(get_current_user),
):
    run_url = None if config.GROQ_API_KEY else _workers_ai_run_url()
    if not config.GROQ_API_KEY and run_url is None:
        raise HTTPException(
            status_code=503,
            detail="Voice notes are not switched on here yet.",
        )

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Nothing was recorded. Try again.")
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(
            status_code=413,
            detail="That recording is too large to read. Send a shorter one.",
        )

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            if run_url is None:
                text = await _read_with_groq(
                    client, file.filename or "audio.webm", data, file.content_type or "audio/webm"
                )
            else:
                text = await _read_with_workers_ai(client, run_url, data)
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="The recording took too long to read. Try again.")
    except Exception as e:
        logger.exception("Transcription call failed")
        raise HTTPException(status_code=502, detail=_UNREADABLE) from e

    return {"text": text}
