"""
Memory API: the owner's view of their persona's sealed memory (agent/sealed_memory.py).

  GET    /api/memory/              every fact the persona remembers, newest first
  GET    /api/memory/search?q=     the facts closest to a question
  POST   /api/memory/              remember a fact the owner typed
  DELETE /api/memory/{memory_id}   forget one fact

Facts are opened with the owner's own key on the way out. Each remember and forget leaves a receipt on the owner's
chain; the receipt carries the fact's SHA-256, which is also returned here, so the two can be matched.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from agent import sealed_memory
from api.auth import get_current_user

_WIPED = "Memory is off for your persona since you wiped it in the vault."

router = APIRouter()


class RememberBody(BaseModel):
    fact: str = Field(min_length=1, max_length=280)


def _ready() -> None:
    if not sealed_memory.available():
        raise HTTPException(status_code=503, detail="Sealed memory is not set up on this server.")


# Plain `def` routes: they wait on the database and the model without awaiting, and FastAPI runs them in its thread
# pool so they never hold up the one event loop (see services/api/main.py).
@router.get("/")
def list_memory(user: dict = Depends(get_current_user)):
    if not sealed_memory.available():
        return {"available": False, "facts": []}
    return {"available": True, "facts": sealed_memory.everything(user["id"])}


@router.get("/search")
def search_memory(q: str = Query(min_length=1, max_length=200), user: dict = Depends(get_current_user)):
    _ready()
    return {"facts": sealed_memory.recall(user["id"], q, limit=10, threshold=0.3)}


@router.post("/")
def remember_fact(body: RememberBody, user: dict = Depends(get_current_user)):
    _ready()
    try:
        kept = sealed_memory.remember(user["id"], body.fact)
    except sealed_memory.MemoryWiped as error:
        raise HTTPException(status_code=410, detail=_WIPED) from error
    if not kept:
        raise HTTPException(status_code=400, detail="Nothing to remember.")
    return {"fact": kept}


@router.delete("/{memory_id}")
def forget_fact(memory_id: str, user: dict = Depends(get_current_user)):
    _ready()
    try:
        forgotten = sealed_memory.forget(user["id"], memory_id)
    except sealed_memory.MemoryWiped as error:
        raise HTTPException(status_code=410, detail=_WIPED) from error
    if not forgotten:
        raise HTTPException(status_code=404, detail="No such fact in your memory.")
    return {"forgotten": True}
