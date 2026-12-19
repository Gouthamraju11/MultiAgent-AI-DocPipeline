from __future__ import annotations

import urllib.parse

from shared.aws import batch_handler, get_bytes, put_text, run_stage
from shared.documents import extract_text
from shared.pipeline import classify


def _s3_payload(payload: dict) -> tuple[str, str, str]:
    # S3 sends an event envelope as the SQS message body.
    record = payload["Records"][0]
    key = urllib.parse.unquote_plus(record["s3"]["object"]["key"])
    parts = key.split("/", 2)
    if len(parts) != 3 or parts[0] != "uploads":
        raise ValueError("Unexpected S3 object key")
    return parts[1], key, parts[2]


def process(payload: dict, delivery) -> None:
    job_id, key, filename = _s3_payload(payload)

    def compute(job):
        if job.get("source_key") != key:
            raise ValueError("Unexpected upload")
        content = get_bytes(key)
        if len(content) != job["size_bytes"]:
            raise ValueError("Unexpected upload size")
        text = extract_text(content, filename)
        if len(text.strip()) < 10 or len(text) > 100000:
            raise ValueError("Document exceeds the readable text limits")
        return {**classify(text), "text_key": put_text(job_id, text, job["revision"])}

    run_stage(job_id, "classify", delivery, compute)


def lambda_handler(event: dict, _context: object) -> dict:
    return batch_handler(event, "classify", process)
