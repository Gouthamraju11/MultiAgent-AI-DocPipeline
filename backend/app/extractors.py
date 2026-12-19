from __future__ import annotations

import csv
import io
import json
import re
import shutil
import subprocess
import sys
import zipfile
from collections.abc import Iterable
from pathlib import Path

from serverless.shared.spreadsheets import WorkbookError, read_workbook

SUPPORTED_EXTENSIONS = {".txt", ".md", ".json", ".csv", ".pdf", ".docx", ".xls", ".xlsx"}
# Legacy Word is binary. Never decode arbitrary bytes as text or execute macros.
ANTIWORD = shutil.which("antiword")
if ANTIWORD or sys.platform == "darwin":
    SUPPORTED_EXTENSIONS.add(".doc")
MAX_TEXT_CHARS = 200_000
MAX_DOCX_EXPANDED_BYTES = 40 * 1024 * 1024


class DocumentReadError(ValueError):
    pass


def _bounded(parts: Iterable[str]) -> str:
    lines = []
    size = 0
    for part in parts:
        size += len(part) + bool(lines)
        if size > MAX_TEXT_CHARS:
            raise DocumentReadError(f"Extracted text exceeds {MAX_TEXT_CHARS:,} characters.")
        lines.append(part)
    return "\n".join(lines)


def _fields(pairs) -> str:
    # A single document per request prevents mixing values from different records.
    labels = set()
    lines = []
    for key, value in pairs:
        label = key.strip().replace("_", " ").lower()
        if isinstance(value, str) and any(char in value for char in ("\x00", "\r", "\n")):
            raise DocumentReadError("Use single-line field values or upload plain text.")
        if not label or label in labels or any(char in label for char in (":", "\x00", "\n", "\r")):
            raise DocumentReadError("Field names must be unique and non-empty.")
        labels.add(label)
        if isinstance(value, (dict, list)):
            value = json.dumps(value, ensure_ascii=False, allow_nan=False)
        if value is not None and str(value).strip():
            lines.append(f"{label}: {value}")
    return _bounded(lines)


def _json_text(decoded: str) -> str:
    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise DocumentReadError("Duplicate JSON keys are not supported.")
        return dict(pairs)

    try:
        data = json.loads(decoded, object_pairs_hook=unique)
        json.dumps(data, allow_nan=False, ensure_ascii=False).encode()
    except (ValueError, RecursionError) as exc:
        raise DocumentReadError("Invalid JSON document.") from exc
    if not isinstance(data, dict):
        raise DocumentReadError("Upload one JSON object per document.")
    return _fields(data.items())


def _csv_text(decoded: str) -> str:
    rows = [
        row for row in csv.reader(io.StringIO(decoded), strict=True) if any(c.strip() for c in row)
    ]
    if len(rows) < 2:
        raise DocumentReadError("CSV requires headers and a document row.")
    header = [key.strip().lower() for key in rows[0]]
    if any(len(row) != len(header) for row in rows[1:]):
        raise DocumentReadError("CSV rows must have the same number of columns.")
    if header == ["field", "value"]:
        return _fields(rows[1:])
    if len(rows) != 2:
        raise DocumentReadError("Upload one CSV record or a field,value table.")
    return _fields(zip(header, rows[1], strict=True))


def extract_text(content: bytes, filename: str) -> str:
    extension = Path(filename or "document.txt").suffix.lower()
    if extension not in SUPPORTED_EXTENSIONS:
        raise DocumentReadError("Unsupported file type.")
    if not content:
        raise DocumentReadError("The uploaded file is empty.")

    try:
        if extension in {".xls", ".xlsx"}:
            try:
                return read_workbook(content, extension)
            except WorkbookError as exc:
                raise DocumentReadError(str(exc)) from exc

        if extension == ".doc":
            if not content.startswith(bytes.fromhex("D0CF11E0A1B11AE1")):
                raise DocumentReadError("Could not read .doc document. Save as DOCX and retry.")
            command = (
                [ANTIWORD, "-m", "UTF-8.txt", "-w", "0", "-"]
                if ANTIWORD
                else [
                    "/usr/bin/textutil",
                    "-convert",
                    "txt",
                    "-format",
                    "doc",
                    "-noload",
                    "-stdin",
                    "-stdout",
                ]
            )
            output = subprocess.run(
                command,
                input=content,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                check=True,
                timeout=15,
            ).stdout.decode("utf-8")
            return _bounded(output.splitlines())

        if extension == ".pdf":
            import pypdf

            if not content.startswith(b"%PDF-"):
                raise DocumentReadError("Could not read .pdf document.")
            reader = pypdf.PdfReader(io.BytesIO(content))
            if reader.is_encrypted:
                raise DocumentReadError("Encrypted PDFs are not supported.")
            if len(reader.pages) > 250:
                raise DocumentReadError("PDFs are limited to 250 pages.")
            text = _bounded(page.extract_text() or "" for page in reader.pages)
            if not text.strip():
                # AWS handoff: run Textract here after explicit OCR consent and configuration.
                raise DocumentReadError("No selectable text was found. Scanned PDFs require OCR.")
            return text

        if extension == ".docx":
            import docx

            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                if (
                    len(archive.filelist) > 2000
                    or sum(item.file_size for item in archive.filelist) > MAX_DOCX_EXPANDED_BYTES
                ):
                    raise DocumentReadError("DOCX exceeds the expanded document limit.")
            document = docx.Document(io.BytesIO(content))

            def lines():
                for block in document.iter_inner_content():
                    if isinstance(block, docx.table.Table):
                        for row in block.rows:
                            yield " | ".join(cell.text.strip() for cell in row.cells)
                    else:
                        yield block.text

            return _bounded(lines())

        decoded = content.decode("utf-8-sig")
        if "\x00" in decoded:
            raise DocumentReadError("The file contains binary data.")
        if len(decoded) > MAX_TEXT_CHARS:
            raise DocumentReadError(f"Text files are limited to {MAX_TEXT_CHARS:,} characters.")
        if extension == ".json":
            return _json_text(decoded)
        if extension == ".csv":
            return _csv_text(decoded)
        if extension == ".md":
            decoded = re.sub(r"^#{1,6}[ \t]+", "", decoded, flags=re.MULTILINE)
            decoded = decoded.replace("**", "")
        return decoded
    except DocumentReadError:
        raise
    except UnicodeDecodeError as exc:
        raise DocumentReadError("Text files must be UTF-8 encoded.") from exc
    except Exception as exc:
        raise DocumentReadError(f"Could not read {extension} document.") from exc
