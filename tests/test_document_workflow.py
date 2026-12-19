"""Exercise actual multipart parsers, readers and the full synchronous API."""

import io
import json
import zipfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from unittest.mock import Mock

import pytest
from app.api import create_app
from app.providers import build_provider
from docx import Document
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

INVOICE = "INVOICE\nVendor: Atlas Labs\nInvoice Number: A-42\nTotal Due: $1,234.56"


def pdf(text="", encrypted=False):
    writer = PdfWriter()
    page = writer.add_blank_page(width=600, height=800)
    if text:
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        page[NameObject("/Resources")] = DictionaryObject(
            {
                NameObject("/Font"): DictionaryObject({NameObject("/F1"): font}),
            }
        )
        stream = DecodedStreamObject()
        lines = " ".join(f"({line}) Tj T*" for line in text.splitlines())
        stream.set_data(f"BT /F1 12 Tf 16 TL 30 750 Td {lines} ET".encode())
        page[NameObject("/Contents")] = writer._add_object(stream)
    if encrypted:
        writer.encrypt("test-only")
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


def docx():
    document = Document()
    document.add_heading("INVOICE")
    table = document.add_table(rows=0, cols=2)
    for line in INVOICE.splitlines()[1:]:
        cells = table.add_row().cells
        cells[0].text, cells[1].text = line.split(": ")
    output = io.BytesIO()
    document.save(output)
    return output.getvalue()


@pytest.mark.parametrize(
    ("filename", "content"),
    [
        ("a.PDF", lambda: pdf(INVOICE)),
        ("a.docx", docx),
        ("a.txt", lambda: INVOICE.replace("\n", "\r\n").encode("utf-8-sig")),
        ("a.md", lambda: ("# " + INVOICE.replace("Vendor:", "**Vendor:**")).encode()),
        (
            "a.json",
            lambda: b'{"vendor":"Atlas Labs","invoice_number":"A-42","total_amount":"$1,234.56"}',
        ),
        ("a.csv", lambda: b'vendor,invoice_number,total_amount\nAtlas Labs,A-42,"$1,234.56"'),
        (
            "table.csv",
            lambda: b'field,value\nVendor,Atlas Labs\nInvoice Number,A-42\nTotal Due,"$1,234.56"',
        ),
    ],
)
def test_upload_through_all_three_agents(settings, filename, content):
    with TestClient(create_app(replace(settings, max_upload_bytes=1024 * 1024))) as api:
        response = api.post("/process", files={"file": (filename, content())})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["status"] == "complete"
    stages = result["pipeline"]
    assert stages["agent1_classification"]["doc_type"] == "invoice"
    fields = stages["agent2_extraction"]
    assert fields["vendor"] == "Atlas Labs"
    assert fields["invoice_number"] == "A-42"
    assert fields["total_amount"] == "$1,234.56"
    assert stages["agent3_validation"]["valid"]
    assert not stages["agent3_validation"]["human_review_required"]


@pytest.mark.parametrize(
    ("name", "content", "expected"),
    [
        ("broken.pdf", b"not a real PDF", "Could not read"),
        ("blank.pdf", pdf(), "OCR"),
        ("encrypted.pdf", pdf(INVOICE, encrypted=True), "Encrypted"),
        ("empty.txt", b"", "empty"),
        ("notes.txt", b"binary\0stuff", "binary"),
        ("notes.txt", b"\xff\xfe", "UTF-8"),
        ("bad.docx", b"PK", "Could not read"),
        ("bad.json", b'{"private":"sensitive",}', "JSON"),
        ("bad.json", b'{"total":1,"total":2}', "JSON"),
        ("bad.json", b'{"x":NaN}', "JSON"),
        ("bad.json", b'[{"item":1},{"item":2}]', "one JSON"),
        ("bad.csv", b"vendor,amount\nA,1\nB,2", "one CSV"),
        ("bad.csv", b"vendor,amount\nA", "columns"),
        ("bad.csv", b"vendor,Vendor\nA,B", "unique"),
        ("bad.csv", b'amount,name\n"2,A', "Could not read"),
    ],
)
def test_bad_files_are_not_sent_to_pipeline(settings, name, content, expected):
    with TestClient(create_app(replace(settings, max_upload_bytes=1024 * 1024))) as api:
        response = api.post("/process", files={"file": (name, content)})
    assert response.status_code == 422
    assert expected in response.json()["detail"]
    assert "sensitive" not in response.text
    assert response.headers["cache-control"] == "no-store"


def test_expanded_archive_is_limited(client, monkeypatch):
    monkeypatch.setattr("app.extractors.MAX_DOCX_EXPANDED_BYTES", 1000)
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", "A" * 1001)
    response = client.post("/process", files={"file": ("big.docx", output.getvalue())})
    assert response.status_code == 422
    assert "expanded" in response.text


def test_request_limits_and_redaction(client):
    payload = "PRIVATE" + "x" * 200000
    response = client.post("/process-text", json={"text": payload})
    assert response.status_code == 422 and "PRIVATE" not in response.text
    assert client.post("/process-text", json={"text": payload[:200000]}).status_code == 200
    assert client.post("/process", files={"file": ("a.txt", b"x" * 1024)}).status_code == 200
    response = client.post(
        "/process-text",
        headers={"Content-Type": "application/json"},
        content=iter([b'{"text":"', b"x" * 2402000, b'"}']),
    )
    assert response.status_code == 413
    assert response.headers["x-request-id"]


def test_auto_never_uses_ambient_credentials(settings, monkeypatch):
    monkeypatch.setattr("app.providers._ollama_available", lambda _: False)
    monkeypatch.setenv("AWS_PROFILE", "unused")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "unused")
    assert build_provider(replace(settings, llm_provider="auto")).is_demo


def test_concurrent_documents_remain_isolated(client):
    def submit(i):
        response = client.post("/process-text", json={"text": INVOICE.replace("A-42", f"ID-{i}")})
        assert response.json()["pipeline"]["agent2_extraction"]["invoice_number"] == f"ID-{i}"
        return response.json()["job_id"]

    with ThreadPoolExecutor(max_workers=6) as pool:
        assert len(set(pool.map(submit, range(20)))) == 20


def model_client(settings, monkeypatch, outputs):
    provider = Mock(is_demo=False)
    provider.name = "Test model"
    provider.complete.side_effect = [json.dumps(x) if isinstance(x, dict) else x for x in outputs]
    monkeypatch.setattr("app.api.build_provider", lambda _: provider)
    return TestClient(create_app(settings))


TYPE = {"doc_type": "invoice", "confidence": 0.9, "reasoning": "Invoice number"}
FIELDS = {"vendor": "Atlas Labs", "invoice_number": "A-42", "total_amount": "$1,234.56"}
APPROVED = {"valid": True, "confidence": 0.9, "human_review_required": False}


@pytest.mark.parametrize(
    "outcome",
    [
        TimeoutError("private text"),
        "not JSON",
        {**APPROVED, "valid": False},
        {**APPROVED, "human_review_required": True},
        {**APPROVED, "issues": ["Discrepancy"]},
    ],
)
def test_model_cannot_approve_failed_checks(settings, monkeypatch, outcome):
    with model_client(settings, monkeypatch, [TYPE, FIELDS, outcome]) as api:
        response = api.post("/process-text", json={"text": INVOICE})
    assert response.status_code == 200
    assert "private text" not in response.text
    quality = response.json()["pipeline"]["agent3_validation"]
    assert not quality["valid"] and quality["human_review_required"]


@pytest.mark.parametrize(
    "bad",
    [
        ValueError("private text"),
        '{"x": NaN}',
        '{"x": 1e400}',
        {"vendor": []},
        {"line_items": [None]},
        {"total_amount": True},
        'broken {"x": {"nested": 1}',
    ],
)
def test_partial_model_output_is_never_approved(settings, monkeypatch, bad, caplog):
    with model_client(settings, monkeypatch, [TYPE, FIELDS, bad, APPROVED]) as api:
        response = api.post("/process-text", json={"text": INVOICE + "a" * 5000})
    assert response.status_code == 502
    assert "private text" not in response.text + caplog.text


def test_model_success(settings, monkeypatch):
    with model_client(settings, monkeypatch, [TYPE, FIELDS, APPROVED]) as api:
        response = api.post("/process-text", json={"text": INVOICE})
    assert response.json()["pipeline"]["agent3_validation"]["valid"]


@pytest.mark.parametrize(
    "text",
    [
        INVOICE.replace("Atlas Labs", ""),
        INVOICE.replace("A-42", "  "),
        INVOICE.replace("$1,234.56", "$12,34.56"),
        INVOICE.replace("$1,234.56", "pending"),
        INVOICE + "\nTotal: $1200",
        INVOICE + "\nInvoice No.: 123",
        INVOICE + "\nInvoice Date: 2026-12-01\nDue Date: 2026-11-30",
        "RECEIPT\nMerchant: Oasis\nSubtotal: $10\nTax: $1\nTotal: $10.90",
        "RECEIPT\nSubtotal: $10\nTotal: $10",
        "APPLICATION FORM\nForm Title: Access\nSubmitted By: Jo",
        "APPLICATION FORM\nForm Title: Access\nTeam: A\nTeam: B",
        "AGREEMENT\nParty A: Atlas\nParty B: atlas\nEffective Date: 2026-09-01",
        "AGREEMENT\nParty A: North\nParty B: Atlas\nEffective Date: 2026-02-30",
        "Subject: Hello\nDear Jane,\nSincerely,\nKate",
        "Report\nKey findings\nRecommendations\nNo findings",
        "Something we cannot classify.",
        "Report\nKey findings\nReceipt\nMerchant: Atlas",
    ],
)
def test_review_gate(client, text):
    result = client.post("/process-text", json={"text": text}).json()
    quality = result["pipeline"]["agent3_validation"]
    assert quality["valid"] is False and quality["human_review_required"]
    assert quality["review_reason"]


def test_decimal_and_zero_are_valid(client):
    for text in [
        INVOICE.replace("$1,234.56", "$0"),
        "RECEIPT\nMerchant: Cafe\nSubtotal: $0.10\nTax: $0.20\nTotal: $0.30",
    ]:
        quality = client.post("/process-text", json={"text": text}).json()["pipeline"][
            "agent3_validation"
        ]
        assert quality["valid"] and not quality["human_review_required"]


def test_model_conflicting_chunks_trigger_review(settings, monkeypatch):
    with model_client(settings, monkeypatch, [TYPE, FIELDS, {**FIELDS, "vendor": "Other"}]) as api:
        result = api.post("/process-text", json={"text": INVOICE + "a" * 5000}).json()
    assert result["pipeline"]["agent2_extraction"]["vendor"] is None
    assert result["pipeline"]["agent3_validation"]["human_review_required"]


def test_duplicate_file_fields_rejected(client):
    files = [("file", (name, INVOICE.encode())) for name in ("first.txt", "second.txt")]
    response = client.post("/process", files=files)
    assert response.status_code == 422 and "exactly one" in response.text


@pytest.mark.parametrize(
    ("origin", "status_code"), [("http://localhost:5173", 200), ("https://other.example", 400)]
)
def test_cors_preflight(client, origin, status_code):
    response = client.options(
        "/process-text", headers={"Origin": origin, "Access-Control-Request-Method": "POST"}
    )
    assert response.status_code == status_code
    assert response.headers.get("access-control-allow-origin") == (
        origin if status_code == 200 else None
    )


@pytest.mark.parametrize(
    "source",
    [
        INVOICE + "\nProducts $1000.00\nTax: $34.56",
        "SKILLS\nJava, SQL\nEXPERIENCE\nAnalyst 2024-2026\nEDUCATION\nASU",
        "Morgan Lee\nSKILLS\nWriting\nEXPERIENCE\n2026-09-01\nEDUCATION\nSchool",
    ],
)
def test_numbers_are_not_treated_as_verified_facts(client, source):
    response = client.post("/process-text", json={"text": source})
    assert response.json()["pipeline"]["agent3_validation"]["human_review_required"]


def test_multiline_field_does_not_inject_another_label(client):
    data = {"vendor": "Atlas\nTotal: $300", "invoice_number": "123"}
    response = client.post("/process", files={"file": ("invoice.json", json.dumps(data))})
    assert response.status_code == 422


@pytest.mark.parametrize(
    "change", [{"vendor": "Imaginary LLC"}, {"invoice_number": "X-71"}, {"total_amount": "$0"}]
)
def test_model_approval_cannot_override_source_discrepancies(settings, monkeypatch, change):
    with model_client(settings, monkeypatch, [TYPE, {**FIELDS, **change}, APPROVED]) as api:
        result = api.post("/process-text", json={"text": INVOICE}).json()
    quality = result["pipeline"]["agent3_validation"]
    assert not quality["valid"] and quality["human_review_required"]
    assert "source" in quality["review_reason"]


@pytest.mark.parametrize(
    "invalid",
    [
        '[{"vendor":"one"}]',
        '{"vendor":"one"} {"vendor":"two"}',
        '{"vendor":"one","vendor":"other"}',
        "{}",
        '{"other":42}',
    ],
)
def test_ambiguous_model_response_is_not_used(settings, monkeypatch, invalid):
    with model_client(settings, monkeypatch, [TYPE, invalid, APPROVED]) as api:
        assert api.post("/process-text", json={"text": INVOICE}).status_code == 502
