"""A2A v1.0 on the wire, over the v0.3 handlers.

Spec: https://a2a-protocol.org/latest/specification/ (v1.0) and its normative spec/a2a.proto.
Migration notes: docs/whats-new-v1.md in github.com/a2aproject/A2A.

A persona's JSON-RPC endpoint keeps answering the v0.3 method names exactly as before, and also
answers the v1.0 names (§5.3, §9.4). A v1.0 request is translated into the v0.3 shapes the
handlers, the task store and the x-playdeck-auth check already use; their answers are
translated back into v1.0 shapes. Nothing here touches the database or decides who may call.
"""

from __future__ import annotations

import copy
import re
from datetime import datetime, timezone
from typing import Any, Callable, Optional

from agent.a2a.types import PLAYDECK_AUTH_FAILED

PROTOCOL_VERSION = "1.0"
LEGACY_PROTOCOL_VERSION = "0.3"
SUPPORTED_VERSIONS = frozenset({PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION})

# §5.4: error codes v1.0 adds to those types.py already carries.
A2A_EXTENSION_SUPPORT_REQUIRED = -32008
A2A_VERSION_NOT_SUPPORTED = -32009

# v1.0 method (§5.3) -> the v0.3 method whose handler serves it.
METHODS: dict[str, str] = {
    "SendMessage": "message/send",
    "SendStreamingMessage": "message/stream",
    "GetTask": "tasks/get",
    "CancelTask": "tasks/cancel",
    "SubscribeToTask": "tasks/resubscribe",
    "CreateTaskPushNotificationConfig": "tasks/pushNotificationConfig/set",
    "GetTaskPushNotificationConfig": "tasks/pushNotificationConfig/get",
}
# v1.0 methods with no handler behind them yet. They are answered with UnsupportedOperationError
# rather than "method not found", since they are part of the protocol this endpoint speaks.
UNSUPPORTED_METHODS = frozenset({
    "ListTasks",
    "ListTaskPushNotificationConfigs",
    "DeleteTaskPushNotificationConfig",
    # The card does not declare capabilities.extendedAgentCard, so §3.3.4 asks for
    # UnsupportedOperationError here too.
    "GetExtendedAgentCard",
})

# ProtoJSON enum names (§5.5) for the v0.3 TaskState and Role strings.
_STATES = {
    "submitted": "TASK_STATE_SUBMITTED",
    "working": "TASK_STATE_WORKING",
    "completed": "TASK_STATE_COMPLETED",
    "failed": "TASK_STATE_FAILED",
    "canceled": "TASK_STATE_CANCELED",
    "input-required": "TASK_STATE_INPUT_REQUIRED",
    "rejected": "TASK_STATE_REJECTED",
    "auth-required": "TASK_STATE_AUTH_REQUIRED",
}
_ROLES = {"user": "ROLE_USER", "agent": "ROLE_AGENT"}
_LEGACY_ROLES = {name: role for role, name in _ROLES.items()}

# §3.6: Major.Minor, optionally followed by a patch number that takes no part in negotiation.
_VERSION = re.compile(r"^\s*(\d+)\.(\d+)(?:\.\d+)?\s*$")

_ERROR_INFO = "type.googleapis.com/google.rpc.ErrorInfo"
_ERROR_DOMAIN = "playdeck.co"

Resign = Callable[[dict[str, Any]], dict[str, Any]]


def parse_version(value: str) -> Optional[str]:
    """`Major.Minor` of an A2A-Version value, or None when it is not a version at all."""
    match = _VERSION.match(value)
    return f"{int(match.group(1))}.{int(match.group(2))}" if match else None


# ── v1.0 request -> v0.3 ────────────────────────────────────────────


def message_from_v1(message: Any) -> dict[str, Any]:
    """A v1.0 Message (§4.1.4) in the v0.3 shape the handlers take.

    A message already in the v0.3 shape passes through unchanged. Raises ValueError for a part
    that holds no content or more than one kind of it.
    """
    if not isinstance(message, dict):
        raise ValueError("params.message is required and must be an object.")
    out = dict(message)
    out["kind"] = "message"
    role = message.get("role")
    if isinstance(role, str):
        out["role"] = _LEGACY_ROLES.get(role, role)
    parts = message.get("parts")
    if isinstance(parts, list):
        out["parts"] = [_part_from_v1(part) for part in parts]
    return out


def _part_from_v1(part: Any) -> Any:
    if not isinstance(part, dict) or "kind" in part:
        return part
    # §4.1.6: `content` is a oneof of text, raw, url and data.
    present = [name for name in ("text", "raw", "url", "data") if name in part]
    if len(present) != 1:
        raise ValueError("Each message part holds exactly one of text, raw, url or data.")
    content = present[0]
    out: dict[str, Any]
    if content == "text":
        out = {"kind": "text", "text": part["text"]}
    elif content == "data":
        out = {"kind": "data", "data": part["data"]}
    else:
        file: dict[str, Any] = {"uri" if content == "url" else "bytes": part[content]}
        if part.get("filename"):
            file["name"] = part["filename"]
        if part.get("mediaType"):
            file["mimeType"] = part["mediaType"]
        out = {"kind": "file", "file": file}
    if isinstance(part.get("metadata"), dict):
        out["metadata"] = part["metadata"]
    return out


def send_params_from_v1(params: dict[str, Any]) -> dict[str, Any]:
    """SendMessageRequest (§3.2.1) -> v0.3 MessageSendParams."""
    out: dict[str, Any] = {"message": message_from_v1(params.get("message"))}
    configuration = params.get("configuration")
    if isinstance(configuration, dict):
        legacy: dict[str, Any] = {}
        if isinstance(configuration.get("acceptedOutputModes"), list):
            legacy["acceptedOutputModes"] = configuration["acceptedOutputModes"]
        if "historyLength" in configuration:
            legacy["historyLength"] = configuration["historyLength"]
        push = configuration.get("taskPushNotificationConfig")
        if isinstance(push, dict):
            legacy["pushNotificationConfig"] = _push_config_from_v1(push)
        out["configuration"] = legacy
    if isinstance(params.get("metadata"), dict):
        out["metadata"] = params["metadata"]
    return out


def _push_config_from_v1(config: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"url": config.get("url")}
    if config.get("token"):
        out["token"] = config["token"]
    authentication = config.get("authentication")
    if isinstance(authentication, dict) and authentication.get("credentials"):
        out["authentication"] = {"credentials": authentication["credentials"]}
    return out


def push_config_params_from_v1(method: str, params: dict[str, Any]) -> dict[str, Any]:
    """The v1.0 push config requests (§3.1.7, §3.1.8) as the v0.3 handlers read them.

    v1.0 names the task `taskId` and the config `id`; the v0.3 get handler reads `id` as the
    task, so only `taskId` is passed on.
    """
    if method == "CreateTaskPushNotificationConfig":
        return {"taskId": params.get("taskId"), "pushNotificationConfig": _push_config_from_v1(params)}
    return {"taskId": params.get("taskId")}


# ── v0.3 answer -> v1.0 ─────────────────────────────────────────────


def task_to_v1(task: dict[str, Any], resign: Optional[Resign] = None) -> dict[str, Any]:
    """A v0.3 Task as a v1.0 Task (§4.1.1). `resign` re-signs messages after reshaping."""
    out: dict[str, Any] = {"id": task["id"]}
    if task.get("contextId"):
        out["contextId"] = task["contextId"]
    out["status"] = _status_to_v1(task.get("status") or {}, resign)
    artifacts = [_artifact_to_v1(artifact) for artifact in task.get("artifacts") or []]
    if artifacts:
        out["artifacts"] = artifacts
    history = [message_to_v1(message, resign) for message in task.get("history") or []]
    if history:
        out["history"] = history
    if task.get("metadata"):
        out["metadata"] = task["metadata"]
    return out


def message_to_v1(message: dict[str, Any], resign: Optional[Resign] = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "messageId": message.get("messageId"),
        "role": _ROLES.get(message.get("role"), "ROLE_UNSPECIFIED"),
        "parts": [_part_to_v1(part) for part in message.get("parts") or []],
    }
    for name in ("contextId", "taskId", "metadata", "extensions", "referenceTaskIds"):
        if message.get(name):
            out[name] = copy.deepcopy(message[name])
    return resign(out) if resign is not None else out


def _part_to_v1(part: dict[str, Any]) -> dict[str, Any]:
    kind = part.get("kind")
    if kind == "text":
        out: dict[str, Any] = {"text": part.get("text", "")}
    elif kind == "data":
        out = {"data": part.get("data")}
    elif kind == "file":
        file = part.get("file") or {}
        out = {"url": file["uri"]} if "uri" in file else {"raw": file.get("bytes", "")}
        if file.get("name"):
            out["filename"] = file["name"]
        if file.get("mimeType"):
            out["mediaType"] = file["mimeType"]
    else:
        raise ValueError(f"A stored message part has an unknown kind: {kind!r}")
    if part.get("metadata"):
        out["metadata"] = part["metadata"]
    return out


def _artifact_to_v1(artifact: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "artifactId": artifact.get("artifactId"),
        "parts": [_part_to_v1(part) for part in artifact.get("parts") or []],
    }
    for name in ("name", "description", "metadata", "extensions"):
        if artifact.get(name):
            out[name] = artifact[name]
    return out


def _status_to_v1(status: dict[str, Any], resign: Optional[Resign]) -> dict[str, Any]:
    out: dict[str, Any] = {"state": _STATES.get(status.get("state"), "TASK_STATE_UNSPECIFIED")}
    if isinstance(status.get("message"), dict):
        out["message"] = message_to_v1(status["message"], resign)
    timestamp = _utc_millis(status.get("timestamp"))
    if timestamp:
        out["timestamp"] = timestamp
    return out


def stream_event_to_v1(event: dict[str, Any], resign: Optional[Resign] = None) -> dict[str, Any]:
    """A v0.3 stream event as a v1.0 StreamResponse (§3.2.3): the kind becomes the member name."""
    kind = event.get("kind")
    if kind == "status-update":
        update: dict[str, Any] = {
            "taskId": event["taskId"],
            "contextId": event["contextId"],
            "status": _status_to_v1(event.get("status") or {}, resign),
        }
        return {"statusUpdate": update}
    if kind == "artifact-update":
        update = {
            "taskId": event["taskId"],
            "contextId": event["contextId"],
            "artifact": _artifact_to_v1(event["artifact"]),
        }
        if event.get("append"):
            update["append"] = True
        if event.get("lastChunk"):
            update["lastChunk"] = True
        return {"artifactUpdate": update}
    if kind == "task":
        return {"task": task_to_v1(event, resign)}
    raise ValueError(f"Not a stream event: {kind!r}")


def push_config_to_v1(result: dict[str, Any], config_id: Any = None) -> dict[str, Any]:
    """A v0.3 TaskPushNotificationConfig as the flat v1.0 one (spec/a2a.proto)."""
    config = result.get("pushNotificationConfig") or {}
    out: dict[str, Any] = {"taskId": result.get("taskId"), "url": config.get("url")}
    if isinstance(config_id, str) and config_id:
        out["id"] = config_id
    if config.get("token"):
        out["token"] = config["token"]
    return out


def error_to_v1(envelope: dict[str, Any]) -> dict[str, Any]:
    """A JSON-RPC error envelope with its details in the v1.0 form (§9.5).

    `data` becomes a list of google.rpc.ErrorInfo objects. A request with no x-playdeck-auth
    at all that reaches the badge path (a caller the gateway let through on its Concordium badge)
    is refused as ExtensionSupportRequiredError (§3.3.4): on that path the extension is required.
    """
    error = dict(envelope.get("error") or {})
    data = error.get("data")
    if isinstance(data, dict):
        reason = str(data.get("reason") or "error")
        if error.get("code") == PLAYDECK_AUTH_FAILED and reason == "missing_auth":
            error["code"] = A2A_EXTENSION_SUPPORT_REQUIRED
        info: dict[str, Any] = {"@type": _ERROR_INFO, "reason": reason.upper(), "domain": _ERROR_DOMAIN}
        # ErrorInfo.metadata is a map of strings.
        metadata = {key: str(value) for key, value in data.items() if key != "reason" and value is not None}
        if metadata:
            info["metadata"] = metadata
        error["data"] = [info]
    return {**envelope, "error": error}


def _utc_millis(value: Any) -> Optional[str]:
    """§5.6.1: an ISO 8601 UTC timestamp with milliseconds and a Z. None when unreadable."""
    if not isinstance(value, str) or not value:
        return None
    try:
        moment = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    moment = moment.astimezone(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"
