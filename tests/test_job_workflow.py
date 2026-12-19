"""Exercise the pre-existing queued handlers offline. No SDK client is created."""

import io
import json
from copy import deepcopy
from unittest.mock import Mock
from urllib.parse import quote

import pytest
from handlers import classify, create_job, extract, get_job, validate
from shared import aws, pipeline

AUTH = {
    "requestContext": {
        "authorizer": {"jwt": {"claims": {"iss": "https://id.example", "sub": "owner"}}}
    }
}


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
    assert create_job.lambda_handler({**AUTH, "body": body}, None)["statusCode"] == 400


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

    model = Mock(
        side_effect=[
            {"doc_type": "invoice", "confidence": 0.9, "reasoning": "Invoice"},
            {"vendor": "Atlas", "invoice_number": "Q-1", "total_amount": "$6"},
            {"valid": True, "issues": [], "confidence": 0.95, "human_review_required": False},
        ]
    )
    monkeypatch.setattr(pipeline, "complete_json", model)
    content = b"Invoice Number: Q-1\nVendor: Atlas\nTotal Due: $6"
    intake = create_job.lambda_handler(
        {**AUTH, "body": json.dumps({"filename": "a" * 200 + ".TXT", "size_bytes": len(content)})},
        None,
    )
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
    assert len(sent) == 2
    assert len(jobs[job_id]["audit_trail"]) == 4
    args = {**AUTH, "pathParameters": {"job_id": job_id}}
    output = get_job.lambda_handler(args, None)
    job = json.loads(output["body"])
    assert job["status"] == "COMPLETE" and job["validation"]["valid"]
    assert job["extraction"]["vendor"] == "Atlas"
    assert job["classification"]["confidence"] == 0.9
    assert "text_key" not in output["body"] and "source_key" not in output["body"]
    assert "owner" not in output["body"] and "revision" not in output["body"]
    assert storage.generate_presigned_url.call_args.kwargs["Params"]["IfNoneMatch"] == "*"
    other = deepcopy(args)
    other["requestContext"]["authorizer"]["jwt"]["claims"]["sub"] = "other"
    assert get_job.lambda_handler(other, None)["statusCode"] == 404
    jobs[job_id]["expires_at"] = 1
    assert get_job.lambda_handler(args, None)["statusCode"] == 404


def test_batch_handles_multiple_uploads_and_redacts_failures(monkeypatch, caplog):
    seen = []

    def process(message, delivery):
        assert delivery == ("delivery", True)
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
    assert "private document content" not in caplog.text


@pytest.mark.parametrize("decision", [False, "false", None, 1])
def test_queued_model_must_explicitly_pass(monkeypatch, decision):
    monkeypatch.setattr(
        pipeline,
        "complete_json",
        lambda *_: {"valid": decision, "issues": [], "human_review_required": False},
    )
    result = pipeline.validate({"merchant": "Atlas", "total": "$1"}, "receipt")
    assert not result["valid"] and result["human_review_required"]


def test_no_anonymous_intake_or_lookup():
    fake = {"owner": "victim", "body": '{"filename":"doc.pdf","size_bytes":12}'}
    assert create_job.lambda_handler(fake, None)["statusCode"] == 401
    assert get_job.lambda_handler(fake, None)["statusCode"] == 401


@pytest.mark.parametrize("size", [0, -2, True, 1.5, 10485761, "23", None])
def test_invalid_size_refused_before_storage(size):
    body = json.dumps({"filename": "report.pdf", "size_bytes": size})
    assert create_job.lambda_handler({**AUTH, "body": body}, None)["statusCode"] == 400


@pytest.fixture
def state(monkeypatch):
    """Emulate revision-guarded writes, including a stale worker losing its claim."""
    from botocore.exceptions import ClientError

    job = {"job_id": "job", "status": "AWAITING_UPLOAD", "expires_at": 10000}
    monkeypatch.setattr(aws.time, "time", lambda: 100)
    monkeypatch.setenv("NEXT_QUEUE_URL", "offline")
    monkeypatch.setattr(aws, "get_job", lambda job_id: deepcopy(job))
    store = Mock()

    def put(Item, ConditionExpression, ExpressionAttributeValues, **kwargs):
        assert "expires_at > :now" in ConditionExpression
        if ":id" in ExpressionAttributeValues:
            assert "#message <> :id" in ConditionExpression
        assert "#rev" in ConditionExpression
        if (
            job.get("revision") != ExpressionAttributeValues.get(":expected")
            or job["expires_at"] <= ExpressionAttributeValues[":now"]
        ):
            raise ClientError({"Error": {"Code": "ConditionalCheckFailedException"}}, "PutItem")
        job.clear()
        job.update(deepcopy(Item))

    store.put_item.side_effect = put
    monkeypatch.setattr(aws, "table", lambda: store)
    monkeypatch.setattr(aws, "send", Mock())
    return job


def test_concurrent_duplicate_and_different_delivery_id(state):
    def compute(job):
        with pytest.raises(RuntimeError, match="in progress"):
            aws.run_stage(
                "job", "classify", ("second", True), lambda _: pytest.fail("double charge")
            )
        return {"doc_type": "invoice"}

    aws.run_stage("job", "classify", ("first", False), compute)
    for message in ("first", "second"):
        aws.run_stage("job", "classify", (message, False), lambda _: pytest.fail("double charge"))
    assert state["classify_completed_message"] == "first"
    assert state["status"] == "EXTRACTION_QUEUED"
    aws.send.assert_called_once()


def test_forwarding_failure_replays_without_new_model_call(state):
    compute = Mock(return_value={"doc_type": "invoice"})
    aws.send.side_effect = [RuntimeError("sensitive"), None]
    with pytest.raises(RuntimeError):
        aws.run_stage("job", "classify", ("first", True), compute)
    assert state["pending_stage"] == "classify"
    assert state["status"] == "FAILED" and "sensitive" not in str(state)
    aws.run_stage("job", "classify", ("replay", False), compute)
    assert "pending_stage" not in state and "failed_stage" not in state
    assert state["status"] == "EXTRACTION_QUEUED"
    compute.assert_called_once()
    assert aws.send.call_count == 2


def test_stale_worker_cannot_overwrite_completed_result_or_record_failure(state, monkeypatch):
    from botocore.exceptions import ClientError

    state.update(classification={}, extraction={})

    def stale(job):
        monkeypatch.setattr(aws.time, "time", lambda: 300)
        aws.run_stage("job", "validate", ("reclaim", False), lambda _: {"valid": False})
        return {"valid": True}

    with pytest.raises(ClientError):
        aws.run_stage("job", "validate", ("old", True), stale)
    assert state["status"] == "COMPLETE" and state["validation"] == {"valid": False}
    assert "failed_stage" not in state


def test_consumer_can_claim_before_sender_receipt(state):
    def dispatch(url, payload):
        if "extraction" not in state:
            aws.run_stage(
                "job", "extract", ("extract-message", False), lambda _: {"vendor": "Atlas"}
            )
        else:
            aws.run_stage("job", "validate", ("validate-message", False), lambda _: {"valid": True})

    aws.send.side_effect = dispatch
    aws.run_stage("job", "classify", ("classify-message", False), lambda _: {"doc_type": "invoice"})
    assert state["status"] == "COMPLETE" and "pending_stage" not in state
    assert len(state["audit_trail"]) == 3


def test_replay_isolates_one_document_per_message():
    from replay import select_body

    records = [{"s3": {"object": {"key": f"uploads/{job}/file.pdf"}}} for job in ("a", "b")]
    received = {
        "Messages": [
            {
                "MessageId": "id",
                "Body": json.dumps({"Records": records}),
                "ReceiptHandle": "private",
            }
        ]
    }
    assert select_body(received, "classify", "id", "b") == {"Records": [records[1]]}
    with pytest.raises(ValueError):
        select_body(received, "classify", "other", "b")
    with pytest.raises(ValueError):
        select_body(received, "classify", "id", "absent")
    received["Messages"][0]["Body"] = json.dumps({"job_id": "b", "text_key": "private"})
    assert select_body(received, "extract", "id", "b") == {"job_id": "b", "correlation_id": "b"}


def test_retry_delay_uses_receipt_count(monkeypatch):
    client = Mock()
    monkeypatch.setenv("SOURCE_QUEUE_URL", "source")
    monkeypatch.setattr(aws, "sqs_client", lambda: client)
    monkeypatch.setattr(aws.random, "randint", lambda *_: 0)
    for count in [1, 2, 3, 4]:
        aws.extend_visibility(
            {"receiptHandle": "receipt", "attributes": {"ApproximateReceiveCount": str(count)}}
        )
    assert [
        c.kwargs["VisibilityTimeout"] for c in client.change_message_visibility.call_args_list
    ] == [10, 20, 40, 80]
