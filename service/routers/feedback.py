"""Relay bug and feature requests to the shared Pragmatic Fox support Worker.

That Worker emails support@pragmaticfox.com and adds the report to the Boards
inbox, where it becomes a card on the AE Bridge board. Only the fields typed
into the form, plus the panel's context lines, are sent.
"""
from __future__ import annotations

import os
import re
import uuid
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from ..auth import require_session

router = APIRouter(prefix="/v1/feedback", dependencies=[Depends(require_session)])

SUPPORT_HOST = "difference-engine-support.andrewcohenvfx.workers.dev"
SUPPORT_PATH = "/v1/bug-reports"
FEEDBACK_URL = os.environ.get("AEBRIDGE_FEEDBACK_URL", f"https://{SUPPORT_HOST}{SUPPORT_PATH}").strip()


class FeedbackRequest(BaseModel):
    kind: str = Field(pattern="^(bug|feature)$")
    title: str = Field(min_length=3, max_length=120)
    details: str = Field(min_length=10, max_length=5000)
    name: str = Field(min_length=1, max_length=100)
    email: str = Field(min_length=3, max_length=254)
    context: dict[str, str] = Field(default_factory=dict)

    @field_validator("email")
    @classmethod
    def valid_email(cls, value: str) -> str:
        value = value.strip()
        if not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", value):
            raise ValueError("Add a valid email address")
        return value

    @field_validator("context")
    @classmethod
    def valid_context(cls, value: dict[str, str]) -> dict[str, str]:
        if len(value) > 12:
            raise ValueError("Too many context fields")
        if any(len(key) > 40 or len(item) > 200 for key, item in value.items()):
            raise ValueError("Context field is too long")
        return value


def _support_url() -> str:
    parsed = urlparse(FEEDBACK_URL)
    local = parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1"}
    if not (local or (parsed.scheme == "https" and parsed.hostname == SUPPORT_HOST)) or parsed.path != SUPPORT_PATH:
        raise HTTPException(status_code=503, detail="Feedback service is not configured")
    return FEEDBACK_URL


def support_payload(feedback: dict) -> dict:
    context = feedback.get("context") or {}
    lines = [feedback["details"], "", f"Submitted by: {feedback['name']}"]
    if context:
        lines += ["", "AE Bridge context:"] + [f"- {key}: {value}" for key, value in context.items()]
    version = context.get("Helper version") or context.get("UI build") or ""
    return {
        "app": "ae-bridge",
        "source": "avid-panel",
        "kind": feedback["kind"],
        "summary": feedback["title"],
        "description": "\n".join(lines)[:5000],
        "email": feedback["email"],
        "appVersion": version[:40],
        "requestId": str(uuid.uuid4()),
    }


def forward_feedback(feedback: dict) -> dict:
    payload = support_payload(feedback)
    try:
        response = httpx.post(_support_url(), json=payload, timeout=20.0)
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502,
            detail="Could not reach AE Bridge support. Please try again.",
        ) from exc

    try:
        body = response.json()
    except ValueError:
        body = {}
    if not isinstance(body, dict):
        body = {}
    delivered = (
        not response.is_error and body.get("ok") is True
        and body.get("emailAccepted") is True and body.get("tracked") is True
    )
    if not delivered:
        detail = body.get("message")
        if not isinstance(detail, str) or len(detail) >= 400:
            detail = "AE Bridge support could not accept the request. Please try again."
        raise HTTPException(status_code=502 if response.status_code >= 500 or not response.is_error else response.status_code, detail=detail)
    return {"ok": True, "reportId": body.get("reportId"), "emailSent": True}


@router.post("")
def submit_feedback(request: FeedbackRequest) -> dict:
    return forward_feedback(request.model_dump(mode="json"))
