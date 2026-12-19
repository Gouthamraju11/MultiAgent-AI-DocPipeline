from __future__ import annotations

from shared.aws import batch_handler, get_text, run_stage
from shared.pipeline import extract


def process(payload: dict, delivery) -> None:
    def compute(job):
        return extract(
            get_text(job["classification"]["text_key"]), job["classification"]["doc_type"]
        )

    run_stage(str(payload["job_id"]), "extract", delivery, compute)


def lambda_handler(event: dict, _context: object) -> dict:
    return batch_handler(event, "extract", process)
