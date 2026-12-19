"""Read one business document per workbook, without evaluating formulas or links."""

from __future__ import annotations

import io
import zipfile
from collections.abc import Iterable
from datetime import date, datetime

MAX_ROWS = 5000
MAX_COLS = 128
MAX_CELLS = 50000
MAX_CHARS = 200000
MAX_EXPANDED = 40 * 1024 * 1024


class WorkbookError(ValueError):
    pass


def _cell(value) -> str:
    if isinstance(value, datetime) and value.time() == datetime.min.time():
        value = value.date()
    if isinstance(value, date):
        return value.isoformat()
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    result = str(value).strip()
    if any(char in result for char in ("\n", "\r", "\0")):
        raise WorkbookError("Use single-line Excel values.")
    return result


def _xlsx(content: bytes):
    from openpyxl import load_workbook

    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        if (
            len(archive.filelist) > 2000
            or sum(i.file_size for i in archive.filelist) > MAX_EXPANDED
        ):
            raise WorkbookError("XLSX exceeds the expanded document limit.")
        if any(i.filename.lower().endswith("vbaproject.bin") for i in archive.filelist):
            raise WorkbookError("Macro-enabled workbooks are unsupported.")

    book = load_workbook(io.BytesIO(content), read_only=True, data_only=False, keep_links=False)
    try:
        for sheet in book.worksheets:
            # Ignore untrusted worksheet dimensions, including understated ranges.
            sheet.reset_dimensions()
            for row in sheet.iter_rows():
                if any(c.data_type in {"f", "e"} for c in row):
                    raise WorkbookError(
                        "Replace Excel formulas and errors with values before upload."
                    )
                yield sheet.title, [c.value for c in row]
    finally:
        book.close()


def _xls(content: bytes):
    import xlrd

    if not content.startswith(bytes.fromhex("D0CF11E0A1B11AE1")):
        raise WorkbookError("Could not read .xls document.")
    book = xlrd.open_workbook(file_contents=content, on_demand=True, ragged_rows=True)
    try:
        for name in book.sheet_names():
            sheet = book.sheet_by_name(name)
            for i in range(sheet.nrows):
                values = []
                for cell in sheet.row(i):
                    if cell.ctype == xlrd.XL_CELL_ERROR:
                        raise WorkbookError("Replace Excel errors with values before upload.")
                    if cell.ctype == xlrd.XL_CELL_DATE:
                        values.append(xlrd.xldate_as_datetime(cell.value, book.datemode))
                    else:
                        values.append(cell.value)
                yield name, values
            book.unload_sheet(name)
    finally:
        book.release_resources()


def _read_rows(source: Iterable) -> list[list[str]]:
    rows = []
    size = cells = 0
    active = None
    for number, (sheet, values) in enumerate(source, start=1):
        cells += len(values)
        if number > MAX_ROWS or len(values) > MAX_COLS or cells > MAX_CELLS:
            raise WorkbookError("Workbook exceeds the row or cell limit.")
        row = [_cell(v) for v in values]
        size += sum(map(len, row))
        if size > MAX_CHARS:
            raise WorkbookError("Excel text exceeds the character limit.")
        if not any(row):
            continue
        if active is not None and active != sheet:
            raise WorkbookError("Upload one populated worksheet per file.")
        active = sheet
        rows.append(row)
    return rows


def _format(rows: list[list[str]]) -> str:
    if not rows:
        raise WorkbookError("The workbook contains no readable values.")
    width = max(map(len, rows))
    columns = [i for i in range(width) if any(i < len(r) and r[i] for r in rows)]
    rows = [[r[i] if i < len(r) else "" for i in columns] for r in rows]
    if len(columns) == 1:
        return "\n".join(r[0] for r in rows)
    header = [s.lower() for s in rows[0]]
    if header == ["field", "value"]:
        pairs = rows[1:]
    elif len(rows) == 2 and (
        len(columns) > 2
        or header[1].replace("_", " ")
        in {"total", "invoice number", "total amount", "amount", "date", "value", "merchant"}
    ):
        pairs = zip(rows[0], rows[1], strict=True)
    elif len(columns) == 2:
        pairs = rows
    else:
        raise WorkbookError("Upload one Excel record or a two-column field/value sheet.")
    lines = []
    labels = set()
    for key, value in pairs:
        label = key.rstrip(":").strip().replace("_", " ")
        if not label or ":" in label or label.casefold() in labels:
            raise WorkbookError("Use unique, non-empty Excel field names.")
        labels.add(label.casefold())
        lines.append(f"{label}: {value}" if value else label)
    return "\n".join(lines)


def read_workbook(content: bytes, extension: str) -> str:
    try:
        source = _xlsx(content) if extension == ".xlsx" else _xls(content)
        try:
            text = _format(_read_rows(source))
        finally:
            source.close()
        if len(text) > MAX_CHARS:
            raise WorkbookError("Excel text exceeds the character limit.")
        return text
    except WorkbookError:
        raise
    except ImportError as exc:
        raise WorkbookError("Install the Excel reader dependencies on the API.") from exc
    except Exception as exc:
        raise WorkbookError(
            f"Could not read {extension} document. Check the format and password protection."
        ) from exc
