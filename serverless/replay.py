"""Prepare a single message body from an exported dead-letter queue receive result.

Offline by design. Reading, sending and deleting live queue messages belong to the
authorized operator. Never print receipt handles or copy unrelated S3 notifications.
"""

from __future__ import annotations

import argparse
import json
import sys

from shared.aws import STAGES, _payloads, _s3_job_id


def select_body(received: dict, stage: str, message_id: str, job_id: str) -> dict:
    matches = []
    for record in received["Messages"]:
        if record["MessageId"] != message_id:
            continue
        for payload in _payloads({"body": record["Body"]}, stage):
            if stage == "classify":
                if _s3_job_id(payload) == job_id:
                    matches.append(payload)
            elif payload.get("job_id") == job_id:
                matches.append({"job_id": job_id, "correlation_id": job_id})
    if len(matches) != 1:
        raise ValueError("Expected one matching document in the selected message")
    return matches[0]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage", required=True, choices=STAGES)
    parser.add_argument("--message-id", required=True)
    parser.add_argument("--job-id", required=True)
    args = parser.parse_args()
    try:
        body = select_body(json.load(sys.stdin), args.stage, args.message_id, args.job_id)
    except (KeyError, ValueError, TypeError):
        parser.error("Invalid or ambiguous selection. No message created.")
    print(json.dumps(body, separators=(",", ":")))
