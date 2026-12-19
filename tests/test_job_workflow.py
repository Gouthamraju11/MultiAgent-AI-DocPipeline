"""Exercise the pre-existing queued handlers offline. No SDK client is created."""

import io
import json
from copy import deepcopy
from unittest.mock import Mock
from urllib.parse import quote

import pytest
from handlers import classify, create_job, extract, get_job, validate
from shared import aws, pipeline


def event(payload, attempts=1):
    return {
        "Records": [
            {
                "messageId": "delivery",
                "attributes": {"ApproximateReceiveCount": str(attempts)},
                "body": json.dumps(payload),
            }
        ]
    }


@pytest.mark.parametrize(
    "body",
    [
        "[]",
        "null",
        "{",
        "42",
        '{"filename":42}',
        '{"filename":"bad.exe"}',
        '{"filename":"a.pdf","content_type":"x\\ny"}',
    ],
)
def test_invalid_intake_stops_before_storage(monkeypatch, body):
    monkeypatch.setattr(create_job, "table", lambda: pytest.fail("Unexpected storage call"))
    assert create_job.lambda_handler({"body": body}, None)["statusCode"] == 400


def test_job_handlers_replay_and_results(monkeypatch):
    jobs, objects, sent = {}, {}, []
    store, storage, queue = Mock(), Mock(), Mock()
    monkeypatch.setenv("DOCUMENT_BUCKET", "offline")
    monkeypatch.setenv("NEXT_QUEUE_URL", "offline")
    monkeypatch.setattr(aws, "table", lambda: store)
    monkeypatch.setattr(aws, "s3_client", lambda: storage)
    monkeypatch.setattr(aws, "sqs_client", lambda: queue)
    monkeypatch.setattr(create_job, "table", lambda: store)
    monkeypatch.setattr(create_job, "s3_client", lambda: storage)
    storage.generate_presigned_url.return_value = "offline"
    storage.get_object.side_effect = lambda Key, **_: {"Body": io.BytesIO(objects[Key])}
    storage.put_object.side_effect = lambda Key, Body, **_: objects.update({Key: Body})
    queue.send_message.side_effect = lambda MessageBody, **_: sent.append(json.loads(MessageBody))
    store.put_item.side_effect = lambda Item, **_: jobs.update({Item["job_id"]: Item})
    store.get_item.side_effect = lambda Key, **_: {"Item": deepcopy(jobs[Key["job_id"]])}

    def update(Key, ConditionExpression, ExpressionAttributeValues, ExpressionAttributeNames, **_):
        job = jobs[Key["job_id"]]
        assert "attribute_exists(job_id)" in ConditionExpression
        assert "attribute_not_exists(#output)" in ConditionExpression
        field = ExpressionAttributeNames["#output"]
        assert field not in job
        values = ExpressionAttributeValues
        job["status"] = values[":status"]
        if ":output" in values:
            job[field] = values[":output"]
            job["audit_trail"].extend(values[":event"])

    store.update_item.side_effect = update
    model = Mock(
        side_effect=[
            {"doc_type": "invoice", "confidence": 0.9, "reasoning": "Invoice"},
            {"vendor": "Atlas", "invoice_number": "Q-1", "total_amount": "$6"},
            {"valid": True, "issues": [], "confidence": 0.95, "human_review_required": False},
        ]
    )
    monkeypatch.setattr(pipeline, "complete_json", model)
    intake = create_job.lambda_handler({"body": json.dumps({"filename": "a" * 200 + ".TXT"})}, None)
    assert intake["statusCode"] == 201
    job_id = json.loads(intake["body"])["job_id"]
    key = jobs[job_id]["source_key"]
    assert key.endswith(".txt")
    objects[key] = b"Invoice Number: Q-1\nVendor: Atlas\nTotal Due: $6"
    upload = {"Records": [{"s3": {"object": {"key": quote(key, safe="")}}}]}
    for handler, payload in [(classify, upload), (extract, None), (validate, None)]:
        message = event(payload or sent[-1])
        for _ in range(2):
            assert handler.lambda_handler(message, None) == {"batchItemFailures": []}

    assert model.call_count == 3
    assert len(jobs[job_id]["audit_trail"]) == 4
    args = {"pathParameters": {"job_id": job_id}}
    output = get_job.lambda_handler(args, None)
    job = json.loads(output["body"])
    assert job["status"] == "COMPLETE" and job["validation"]["valid"]
    assert job["extraction"]["vendor"] == "Atlas"
    assert job["classification"]["confidence"] == 0.9
    assert "text_key" not in output["body"] and "source_key" not in output["body"]
    jobs[job_id]["expires_at"] = 1
    assert get_job.lambda_handler(args, None)["statusCode"] == 404


def test_batch_handles_multiple_uploads_and_redacts_failures(monkeypatch, caplog):
    seen = []
    failed = Mock()
    monkeypatch.setattr(aws, "fail_job", failed)

    def process(message):
        job, _, _ = classify._s3_payload(message)
        seen.append(job)
        if job == "two":
            raise RuntimeError("private document content")

    payload = {
        "Records": [
            {"s3": {"object": {"key": f"uploads%2F{job}%2Fa.txt"}}}
            for job in ("one", "two", "three")
        ]
    }
    result = aws.batch_handler(event(payload, attempts=4), "classify", process)
    assert result == {"batchItemFailures": [{"itemIdentifier": "delivery"}]}
    assert seen == ["one", "two", "three"]
    assert failed.call_args.args[0] == "two"
    assert failed.call_args.args[-1] is True
    assert "private document content" not in caplog.text


def test_late_failure_cannot_overwrite_completed_status(monkeypatch):
    store = Mock()
    monkeypatch.setattr(aws, "table", lambda: store)
    aws.fail_job("job", "validate", ValueError("private"), True)
    update = store.update_item.call_args.kwargs
    assert "#status IN" in update["ConditionExpression"]
    assert update["ExpressionAttributeValues"][":status"] == "FAILED"
    assert "private" not in str(update)


@pytest.mark.parametrize("decision", [False, "false", None, 1])
def test_queued_model_must_explicitly_pass(monkeypatch, decision):
    monkeypatch.setattr(
        pipeline,
        "complete_json",
        lambda *_: {"valid": decision, "issues": [], "human_review_required": False},
    )
    result = pipeline.validate({"merchant": "Atlas", "total": "$1"}, "receipt")
    assert not result["valid"] and result["human_review_required"]
