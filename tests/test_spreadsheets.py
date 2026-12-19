import io
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime

import pytest
from app.api import create_app
from document_samples import EXCEL_ROWS as INVOICE
from document_samples import workbook
from fastapi.testclient import TestClient
from shared.documents import extract_text
from shared.spreadsheets import WorkbookError, _format, _read_rows


def legacy():
    import xlwt

    book = xlwt.Workbook()
    sheet = book.add_sheet("Invoice")
    for index, row in enumerate(INVOICE):
        for column, value in enumerate(row):
            sheet.write(index, column, value)
    data = io.BytesIO()
    book.save(data)
    return data.getvalue()


def test_spreadsheet_cells():
    result = _format(
        _read_rows([("doc", ["Date", datetime(2026, 1, 1)]), ("doc", ["Total", 42.0])])
    )
    assert result == "Date: 2026-01-01\nTotal: 42"
    assert _format(_read_rows([("doc", row) for row in INVOICE])).endswith("Total Due: 945.25")
    with pytest.raises(WorkbookError, match="worksheet"):
        _read_rows([("a", ["Invoice"]), ("b", ["Invoice"])])
    with pytest.raises(WorkbookError, match="unique"):
        _format([["field", "value"], ["Invoice_number", "A"], ["invoice number", "B"]])


@pytest.mark.parametrize("ext,make", [("xlsx", lambda: workbook(INVOICE)), ("xls", legacy)])
def test_excel_through_both_readers(settings, ext, make):
    content = make()
    name = "Invoice." + ext.upper()
    assert "Invoice Number: ID-145" in extract_text(content, name)
    with TestClient(create_app(replace(settings, max_upload_bytes=1000000))) as api:
        response = api.post("/process", files={"file": (name, content)})
    assert response.status_code == 200, response.text
    pipeline = response.json()["pipeline"]
    assert pipeline["agent2_extraction"]["invoice_number"] == "ID-145"
    assert pipeline["agent3_validation"]["valid"]


def test_mixed_excel_uploads(settings):
    files = [
        (
            "good.xlsx",
            workbook([["vendor", "invoice_number", "total_amount"], ["Atlas", "A-12", 534]]),
        ),
        ("formula.xlsx", workbook([["Total", "=1+2"]])),
        ("empty.xlsx", workbook([])),
        ("bad.xls", b"bad"),
        ("many.xlsx", workbook(INVOICE, second=True)),
        ("multi.xlsx", workbook([["a", "b", "c"], [1, 2, 3], [4, 5, 6]])),
        ("bad.xlsx", b"not a workbook"),
    ]
    with (
        TestClient(create_app(replace(settings, max_upload_bytes=1000000))) as api,
        ThreadPoolExecutor(max_workers=3) as pool,
    ):
        responses = list(pool.map(lambda f: api.post("/process", files={"file": f}), files))
    assert [r.status_code for r in responses] == [200] + [422] * 6
    assert responses[0].json()["pipeline"]["agent2_extraction"]["invoice_number"] == "A-12"
    assert "formula" in responses[1].json()["detail"]
