from __future__ import annotations

from shared.aws import batch_handler, run_stage
from shared.pipeline import validate


def process(payload: dict, delivery) -> None:
    def compute(job):
        return validate(job["extraction"], job["classification"]["doc_type"])

    run_stage(str(payload["job_id"]), "validate", delivery, compute)


def lambda_handler(event: dict, _context: object) -> dict:
    return batch_handler(event, "validate", process)
