import io

from docx import Document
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


EXCEL_ROWS = [
    ["field", "value"],
    ["Vendor", "Atlas"],
    ["Invoice Number", "ID-145"],
    ["Total Due", 945.25],
]


def workbook(rows, second=False):
    from openpyxl import Workbook

    book = Workbook()
    for row in rows:
        book.active.append(row)
    if second:
        book.create_sheet()["A1"] = "Another document"
    data = io.BytesIO()
    book.save(data)
    return data.getvalue()


if __name__ == "__main__":
    import base64
    import json

    files = [pdf(INVOICE), docx(), workbook(EXCEL_ROWS)]
    print(json.dumps([base64.b64encode(data).decode() for data in files]))
