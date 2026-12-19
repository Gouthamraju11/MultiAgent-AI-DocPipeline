from __future__ import annotations

import logging
import re
import time
import uuid
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, UploadFile, status
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import Settings
from app.extractors import SUPPORTED_EXTENSIONS, DocumentReadError, extract_text
from app.limits import RequestSizeLimit
from app.models import HealthResponse, ProcessResponse, TextRequest
from app.pipeline import DocumentPipeline
from app.providers import build_provider

load_dotenv()
logger = logging.getLogger("docpipeline")


def create_app(settings: Settings | None = None) -> FastAPI:
    resolved = settings or Settings.from_env()
    provider = build_provider(resolved)
    pipeline = DocumentPipeline(provider)

    application = FastAPI(
        title="DocPipeline API",
        summary="Classify, extract, and validate structured data from business documents.",
        version="2.0.0",
        docs_url="/docs",
        redoc_url="/redoc",
    )
    application.state.settings = resolved
    application.state.pipeline = pipeline

    application.add_middleware(RequestSizeLimit, max_upload_bytes=resolved.max_upload_bytes)

    if resolved.cors_origins:
        application.add_middleware(
            CORSMiddleware,
            allow_origins=list(resolved.cors_origins),
            allow_credentials=False,
            allow_methods=["GET", "POST"],
            allow_headers=["Content-Type", "X-Request-ID"],
        )

    @application.middleware("http")
    async def request_context(request: Request, call_next):
        request_id = request.headers.get("X-Request-ID", "")
        if not re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", request_id):
            request_id = uuid.uuid4().hex[:12]
        started = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception as exc:
            logger.error("request=%s failed=%s", request_id, type(exc).__name__)
            response = JSONResponse(status_code=500, content={"detail": "Processing failed."})
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Request-ID"] = request_id
        response.headers["X-Process-Time-Ms"] = str(int((time.perf_counter() - started) * 1000))
        return response

    @application.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, _: RequestValidationError) -> JSONResponse:
        # FastAPI's default error body can echo the entire submitted document.
        message = (
            "Provide a file in the file field."
            if request.url.path == "/process"
            else "Provide 10 to 200,000 readable characters in the text field."
        )
        return JSONResponse(status_code=422, content={"detail": message})

    @application.exception_handler(DocumentReadError)
    async def document_error_handler(_: Request, exc: DocumentReadError) -> JSONResponse:
        return JSONResponse(status_code=422, content={"detail": str(exc)})

    @application.get("/")
    async def root() -> dict[str, str]:
        return {
            "service": "DocPipeline API",
            "version": application.version,
            "status": "running",
            "docs": "/docs",
        }

    @application.get("/health", response_model=HealthResponse)
    async def health() -> HealthResponse:
        return HealthResponse(
            llm_provider=provider.name,
            mode="demo" if provider.is_demo else "llm",
            extensions=sorted(ext[1:] for ext in SUPPORTED_EXTENSIONS),
            max_upload_mb=max(1, (resolved.max_upload_bytes + 1024 * 1024 - 1) // (1024 * 1024)),
        )

    async def execute(text: str) -> ProcessResponse:
        # AWS handoff: for asynchronous jobs use the existing queued handlers
        # behind authenticated intake. Keep this route synchronous for local use.
        started = time.perf_counter()
        try:
            stages = await run_in_threadpool(pipeline.run, text)
        except Exception as exc:
            logger.error("Pipeline failed provider=%s error=%s", provider.name, type(exc).__name__)
            if provider.is_demo:
                raise HTTPException(status_code=500, detail="Document processing failed.") from exc
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="The configured AI provider could not complete the pipeline.",
            ) from exc
        return ProcessResponse(
            job_id=uuid.uuid4().hex[:12],
            llm_provider=provider.name,
            pipeline=stages,
            processing_time_ms=int((time.perf_counter() - started) * 1000),
        )

    @application.post("/process", response_model=ProcessResponse)
    async def process_document(request: Request, file: UploadFile) -> ProcessResponse:
        # The multipart parser allows repeated field names. Never silently
        # process the last file in a multi-document request.
        if len((await request.form()).multi_items()) != 1:
            raise HTTPException(status_code=422, detail="Submit exactly one file.")
        filename = file.filename or ""
        extension = Path(filename).suffix.lower()
        if extension not in SUPPORTED_EXTENSIONS:
            raise HTTPException(
                status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                detail=f"Unsupported file type. Supported: {', '.join(sorted(SUPPORTED_EXTENSIONS))}",
            )
        content = await file.read(resolved.max_upload_bytes + 1)
        await file.close()
        if len(content) > resolved.max_upload_bytes:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail=f"File exceeds the configured upload limit ({resolved.max_upload_bytes} bytes).",
            )
        text = await run_in_threadpool(extract_text, content, filename)
        if extension == ".docx":
            # Convert Word label/value rows without changing the raw reader output.
            text = "\n".join(
                line.replace(" | ", ": ", 1) if line.count(" | ") == 1 else line
                for line in text.splitlines()
            )
        if len(text.strip()) < 10:
            raise HTTPException(
                status_code=422,
                detail="Document must contain at least 10 characters of readable text.",
            )
        return await execute(text)

    @application.post("/process-text", response_model=ProcessResponse)
    async def process_text(payload: TextRequest) -> ProcessResponse:
        return await execute(payload.text)

    return application


app = create_app()
