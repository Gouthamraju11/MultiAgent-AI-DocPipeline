"""Trust only claims attached by the configured HTTP API JWT authorizer."""

from __future__ import annotations


def owner(event: dict) -> dict[str, str] | None:
    try:
        claims = event["requestContext"]["authorizer"]["jwt"]["claims"]
        values = {key: claims[key] for key in ("iss", "sub")}
    except (KeyError, TypeError):
        return None
    if not all(isinstance(value, str) and value.strip() for value in values.values()):
        return None
    return values
