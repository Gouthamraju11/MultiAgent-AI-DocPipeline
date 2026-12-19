from __future__ import annotations

import json
import os
import random
import time
from contextlib import closing
from decimal import Decimal
from functools import lru_cache
from typing import Any
from urllib.parse import unquote_plus

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from shared.config import MAX_DOCUMENT_BYTES, document_bucket, table_name
from shared.logging import log


# AWS handoff: these existing lazy clients belong to the queued deployment
# only. Configure the function role, job table, document bucket and queues there.
@lru_cache(maxsize=1)
def table():
    return boto3.resource("dynamodb").Table(table_name())


@lru_cache(maxsize=1)
def s3_client():
    return boto3.client(
        "s3",
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "virtual", "us_east_1_regional_endpoint": "regional"},
        ),
    )


@lru_cache(maxsize=1)
def sqs_client():
    return boto3.client("sqs")


def get_job(job_id: str) -> dict[str, Any]:
    return table().get_item(Key={"job_id": job_id}, ConsistentRead=True).get("Item", {})


def to_dynamo(value: object) -> object:
    """DynamoDB rejects Python floats; preserve numeric precision as Decimal."""
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, list):
        return [to_dynamo(item) for item in value]
    if isinstance(value, dict):
        return {key: to_dynamo(item) for key, item in value.items()}
    return value


def save_job(job: dict, *, claim: tuple[str, str] | None = None) -> None:
    """Fence the entire transition with a revision, including errors and dispatch receipts."""
    revision = int(job.get("revision", 0))
    now = int(time.time())
    names = {"#rev": "revision"}
    values = {":now": now}
    guard = "attribute_exists(job_id) AND expires_at > :now AND "
    if revision:
        guard += "#rev = :expected"
        values[":expected"] = revision
    else:
        guard += "attribute_not_exists(#rev)"
    if claim:
        stage, message_id = claim
        names["#message"] = f"{stage}_completed_message"
        values[":id"] = message_id
        guard += " AND (attribute_not_exists(#message) OR #message <> :id)"
    table().put_item(
        Item=to_dynamo({**job, "revision": revision + 1, "updated_at": now}),
        ConditionExpression=guard,
        ExpressionAttributeNames=names,
        ExpressionAttributeValues=values,
    )
    job["revision"] = revision + 1


# The lease outlives the 120 s worker but expires before normal redelivery.
LEASE_SECONDS = 135
STAGES = {
    "classify": ("classification", "EXTRACTION_QUEUED"),
    "extract": ("extraction", "VALIDATION_QUEUED"),
    "validate": ("validation", "COMPLETE"),
}


def run_stage(job_id, stage, delivery, compute):
    """Persist the next message alongside the result. Redelivery resumes unsent work."""
    field, next_status = STAGES[stage]
    job = get_job(job_id)
    now = int(time.time())
    if not job or job.get("expires_at", 0) <= now:
        raise ValueError("Missing or expired job")
    message_id, final = delivery
    pending = job.get("pending_stage")
    forwarding = pending == stage
    if field in job and not forwarding:
        log("duplicate_delivery", job_id=job_id, stage=stage, message_id=message_id)
        return
    prerequisite = {"extract": "classification", "validate": "extraction"}.get(stage)
    if prerequisite and prerequisite not in job:
        raise ValueError("Out-of-order job")
    # A downstream consumer can arrive before the sender records its receipt.
    # Its claim proves the prior send succeeded and supersedes that receipt.
    if job.get("lease_until", 0) > now and job.get("active_stage") == stage:
        raise RuntimeError("Stage is already in progress")
    if not forwarding:
        job.pop("pending_stage", None)
    job.update(
        active_stage=stage,
        lease_until=now + LEASE_SECONDS,
        status=next_status if forwarding else f"{stage.upper()}_RUNNING",
    )
    job[stage + "_attempts"] = job.get(stage + "_attempts", 0) + 1
    job.pop("last_error", None)
    job.pop("failed_stage", None)
    save_job(job, claim=None if forwarding else (stage, message_id))
    try:
        if not forwarding:
            output = compute(job)
            result = {
                **job,
                field: output,
                "status": next_status,
                stage + "_completed_message": message_id,
                "audit_trail": [
                    *job.get("audit_trail", []),
                    {
                        "stage": stage,
                        "status": "complete",
                        "at": int(time.time()),
                        "message_id": message_id,
                    },
                ],
            }
            if stage == "validate":
                result.pop("lease_until")
                result.pop("active_stage")
            else:
                result["pending_stage"] = stage
            save_job(result)
            job = result
        if stage != "validate":
            send(os.environ["NEXT_QUEUE_URL"], {"job_id": job_id, "correlation_id": job_id})
            for key in ("pending_stage", "lease_until", "active_stage"):
                job.pop(key)
            try:
                save_job(job)
            except ClientError as exc:
                if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
                    raise
                # The downstream claim advanced the revision.
    except Exception as exc:
        # Never save a partial output or advance a newer worker's revision.
        failed = {
            **job,
            "last_error": type(exc).__name__,
            "failed_stage": stage,
            "status": "FAILED" if final else f"{stage.upper()}_RETRYING",
        }
        if field in job and stage != "validate":
            failed["pending_stage"] = stage
        failed.pop("lease_until", None)
        failed.pop("active_stage", None)
        try:
            save_job(failed)
        except Exception as state_error:
            log("failure_state_write_failed", job_id=job_id, error=type(state_error).__name__)
        raise
    log("stage_complete", stage=stage, job_id=job_id, message_id=message_id)


def send(queue_url: str, payload: dict[str, Any]) -> None:
    sqs_client().send_message(
        QueueUrl=queue_url,
        MessageBody=json.dumps(payload, separators=(",", ":")),
        MessageAttributes={
            "job_id": {"DataType": "String", "StringValue": str(payload["job_id"])},
            "correlation_id": {
                "DataType": "String",
                "StringValue": str(payload.get("correlation_id", payload["job_id"])),
            },
        },
    )


def put_text(job_id: str, text: str, revision: int) -> str:
    key = f"artifacts/{job_id}/{revision}/source.txt"
    s3_client().put_object(
        Bucket=document_bucket(),
        Key=key,
        Body=text.encode("utf-8"),
        ContentType="text/plain; charset=utf-8",
        ServerSideEncryption="AES256",
    )
    return key


def get_bytes(key: str) -> bytes:
    with closing(s3_client().get_object(Bucket=document_bucket(), Key=key)["Body"]) as body:
        data = body.read(MAX_DOCUMENT_BYTES + 1)
        if len(data) > MAX_DOCUMENT_BYTES:
            raise ValueError("Document exceeds the processing limit")
        return data


def get_text(key: str) -> str:
    return get_bytes(key).decode("utf-8")


def extend_visibility(record: dict[str, Any]) -> None:
    queue_url = os.getenv("SOURCE_QUEUE_URL")
    receipt = record.get("receiptHandle")
    if not queue_url or not receipt:
        return
    receive_count = int(record.get("attributes", {}).get("ApproximateReceiveCount", "1"))
    delay = min(900, (2 ** min(receive_count, 7)) * 5 + random.randint(0, 5))
    sqs_client().change_message_visibility(
        QueueUrl=queue_url, ReceiptHandle=receipt, VisibilityTimeout=delay
    )


def _payloads(record, stage):
    payload = json.loads(record["body"])
    if not isinstance(payload, dict):
        raise ValueError("Invalid queue message")
    if stage != "classify":
        return [payload]
    if payload.get("Event") == "s3:TestEvent":
        return []
    records = payload.get("Records")
    if not isinstance(records, list) or not records:
        raise ValueError("Missing upload notifications")
    return [{"Records": [item]} for item in records]


def batch_handler(event: dict[str, Any], stage: str, processor) -> dict[str, list[dict[str, str]]]:
    failures = []
    for record in event.get("Records", []):
        message_id = record.get("messageId", "unknown")
        failed = False
        try:
            payloads = _payloads(record, stage)
        except (ValueError, TypeError, KeyError):
            failed = True
            payloads = []
            log("invalid_message", stage=stage, message_id=message_id)
        # Handle every object even if one fails on the last delivery.
        for payload in payloads:
            job_id = str(payload.get("job_id") or _s3_job_id(payload) or "unknown")
            try:
                count = int(record.get("attributes", {}).get("ApproximateReceiveCount", "1"))
                processor(payload, (message_id, count >= 4))
            except Exception as exc:
                failed = True
                log(
                    "stage_failed",
                    stage=stage,
                    job_id=job_id,
                    message_id=message_id,
                    error=type(exc).__name__,
                )
        if failed:
            try:
                extend_visibility(record)
            except Exception as visibility_error:
                log(
                    "visibility_update_failed",
                    message_id=message_id,
                    error=type(visibility_error).__name__,
                )
            failures.append({"itemIdentifier": message_id})
    return {"batchItemFailures": failures}


def _s3_job_id(payload: dict[str, Any]) -> str | None:
    try:
        key = payload["Records"][0]["s3"]["object"]["key"]
        if not isinstance(key, str):
            return None
        parts = unquote_plus(key).split("/", 2)
        return parts[1] if len(parts) == 3 and parts[0] == "uploads" else None
    except (KeyError, IndexError, TypeError):
        return None
