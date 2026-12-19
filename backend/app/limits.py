from starlette.exceptions import HTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.extractors import MAX_TEXT_CHARS


class RequestSizeLimit:
    """Bound the stream before multipart parsing, even without Content-Length."""

    def __init__(self, app: ASGIApp, max_upload_bytes: int):
        self.app = app
        # Allow multipart framing and JSON's worst-case escaped Unicode.
        self.upload_limit = max_upload_bytes + 64 * 1024
        self.json_limit = MAX_TEXT_CHARS * 12 + 1024

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] != "POST":
            await self.app(scope, receive, send)
            return
        remaining = self.upload_limit if scope["path"] == "/process" else self.json_limit

        async def bounded_receive() -> Message:
            nonlocal remaining
            message = await receive()
            remaining -= len(message.get("body", b""))
            if remaining < 0:
                raise HTTPException(status_code=413, detail="Request exceeds the size limit.")
            return message

        await self.app(scope, bounded_receive, send)
