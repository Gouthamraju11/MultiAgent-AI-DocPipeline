from __future__ import annotations

from copy import deepcopy
from typing import Any

from app.models import DocumentType

SCHEMAS: dict[DocumentType, dict[str, Any]] = {
    "invoice": {
        "vendor": None,
        "invoice_number": None,
        "date": None,
        "due_date": None,
        "total_amount": None,
        "line_items": [],
        "tax": None,
        "payment_terms": None,
    },
    "contract": {
        "parties": [],
        "effective_date": None,
        "expiration_date": None,
        "governing_law": None,
        "key_obligations": [],
        "termination_clause": None,
    },
    "receipt": {
        "merchant": None,
        "date": None,
        "items": [],
        "subtotal": None,
        "tax": None,
        "total": None,
        "payment_method": None,
    },
    "form": {"form_title": None, "fields": {}, "submission_date": None, "submitted_by": None},
    "report": {
        "title": None,
        "author": None,
        "date": None,
        "summary": None,
        "key_findings": [],
        "recommendations": [],
    },
    "letter": {
        "sender": None,
        "recipient": None,
        "date": None,
        "subject": None,
        "body_summary": None,
    },
    "resume": {
        "name": None,
        "email": None,
        "phone": None,
        "location": None,
        "summary": None,
        "skills": [],
        "experience": [],
        "education": [],
        "certifications": [],
        "languages": [],
    },
    "unknown": {"raw_content": None, "detected_fields": {}},
}


def empty_schema(doc_type: DocumentType) -> dict[str, Any]:
    return deepcopy(SCHEMAS[doc_type])


def normalize_extraction(value: object, doc_type: DocumentType) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError("LLM extraction response must be a JSON object")
    normalized = empty_schema(doc_type)
    if not normalized.keys() & value.keys():
        raise ValueError("Model response did not contain any schema fields")
    for key, default in normalized.items():
        item = value.get(key)
        if item is None:
            continue
        if isinstance(default, (list, dict)):
            if not isinstance(item, type(default)):
                raise ValueError(f"Invalid collection for {key}")
            if isinstance(item, list) and any(
                not isinstance(entry, (dict, str)) or not entry or not str(entry).strip()
                for entry in item
            ):
                raise ValueError(f"Invalid list entry for {key}")
            if isinstance(item, dict) and any(
                not k.strip() or v is None or not str(v).strip() for k, v in item.items()
            ):
                raise ValueError(f"Invalid mapping entry for {key}")
        elif isinstance(item, bool) or not isinstance(item, (str, int, float)):
            raise ValueError(f"Invalid scalar for {key}")
        normalized[key] = item.strip() if isinstance(item, str) else item
    return normalized
