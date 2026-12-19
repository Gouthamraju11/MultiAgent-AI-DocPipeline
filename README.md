# Multi-Agent AI Document Pipeline

DocPipeline classifies a business document, extracts fields for its type, and flags results that need review. The React workspace displays the source input alongside the result. You can inspect the structured fields and download the complete JSON response.

The default FastAPI pipeline runs locally with deterministic rules. It works without cloud credentials or a model server. Optional model providers use the same three stages. The repository also contains an independent, undeployed AWS design. The local app does not submit AWS jobs.

## Run locally

With Docker Compose, run the following from the repository root.

```bash
docker compose up --build
```

Open [the workspace](http://127.0.0.1:8080). Use **Load sample → Invoice**, then **Process document**. Look for invoice number `NS-2048`, a total of `$945.00` and **Validation passed**. Delete the vendor value and run again. The result should require review. **Export JSON** includes the review decision.

### Development setup

Use Python 3.12 and Node.js 22.12 or newer. From the repository root, start the API in the first terminal.

```bash
python3.12 -m venv .venv
source .venv/bin/activate
make install
make run-api
```

In a second terminal, run `make run-ui`. Open [the development workspace](http://localhost:5173) and [API documentation](http://127.0.0.1:8000/docs). Vite forwards `/api` to the backend. If you use a different server, configure `VITE_PROXY_TARGET` or set `VITE_API_URL` in `frontend/.env.local` and allow the UI origin in `CORS_ORIGINS`.

If the initial health check fails, the UI identifies itself as **Browser only**. Pasted text, UTF-8 TXT, Markdown, JSON and simple unquoted CSV can be previewed on device. Every preview requires human review. Select **Reconnect** to check the API again. A failed submission never automatically switches provider and resubmits the document.

## Document contract

The API accepts one document per request. Supported types are invoice, receipt, contract, form, report, letter and résumé. Ambiguous inputs can return `unknown`.

| Input | Rules |
| --- | --- |
| Text, TXT, MD | At least 10 characters after trimming and at most 200,000 before trimming. Use UTF-8 for files. |
| PDF | Up to 250 pages with selectable text. Encrypted and image-only files require preprocessing. |
| DOCX | Includes paragraphs and table rows. Expanded archive limit of 40 MiB and 2,000 entries. |
| JSON | One object with unique labels. Flat scalar fields such as `vendor`, `invoice_number` and `total_amount` work best. |
| CSV | Headers and one row, or a two-column `field,value` table. Use the API for quoted cells. |

Uploads default to 10 MiB. Extracted text is capped at 200,000 characters. JSON and CSV values must fit on one line. Nested data is serialized into text. The rules engine does not guarantee reconstruction of arbitrary nested data, tables or layouts. The rule-based money checks support decimal dollar amounts with optional USD, dollar sign and grouped thousands. Other formats and discrepancies such as discounts or shipping outside the line items may require manual reconciliation.

| Method | Route | Response |
| --- | --- | --- |
| GET | `/health` | Provider name, operating mode and upload limit |
| POST | `/process` | Pipeline result for a multipart `file` field |
| POST | `/process-text` | Pipeline result for a JSON `text` field |

```bash
curl -fsS http://127.0.0.1:8000/process-text \
  -H 'Content-Type: application/json' \
  -d '{"text":"INVOICE\nVendor: Atlas\nInvoice Number: A-071\nTotal Due: $30.00"}'
```

`status: complete` means processing finished. Check `pipeline.agent3_validation.valid` and `human_review_required` before using the result. Inspect `issues`, `warnings` and `review_reason`. Confidence values in deterministic mode are heuristic scores. They are not calibrated probabilities.

- The classifier scores structural signals. Ties and insufficient evidence return an unknown type.
- The extractor maps fields into a type-specific schema. Model extraction splits long inputs into overlapping chunks. A failed chunk stops processing. Conflicting mandatory scalar values are left unresolved.
- The validator checks required fields, conflicting labels, date order, supported monetary formats and arithmetic where matching inputs are available. A semantic model cannot override a failed rule. Missing or invalid semantic decisions require review.
- The API returns 413 for size limits on the HTTP body or file, 415 for an unsupported extension, 422 for invalid input or unreadable content, and 502 for failed model classification or extraction. Use the `X-Request-ID` header to correlate requests.

The synchronous API keeps no job history. Download needed results before clearing the input. Treat downloaded JSON as sensitive. Review all high-impact decisions against the original document.

## Providers

Use the optional root `.env` file and [environment example](.env.example). Keep credentials outside Git.

| LLM_PROVIDER | Behavior |
| --- | --- |
| `mock` | Default offline rules. No model calls. |
| `ollama` | Uses the configured Ollama endpoint and model. |
| `auto` | Checks the configured Ollama endpoint and falls back to rules. Ambient AWS or Anthropic credentials do not select a cloud provider. |
| `anthropic`, `bedrock` | Existing opt-in adapters. These send text to a cloud model and may incur charges. Leave disabled for local runs. |

## Verification

Activate the virtual environment and install dependencies first.

```bash
make test
(cd frontend && npx playwright install chromium)
make e2e
make audit
```

- `make test` runs pytest, Ruff, Node tests and a production Vite build. The API tests exercise real file readers and multipart requests. The queued workflow uses in-memory storage, queues and model responses.
- `make e2e` starts a dedicated FastAPI process on 8173 and a preview of the built UI on 4173. It runs Chromium through the seven samples, JSON downloads, uploads, recovery, review, mobile layout and reconnection. Leave both ports free and use the default relative API URL.
- `make audit` requires npm registry access. CI also builds both containers and checks document processing through Nginx. These workflows do not deploy infrastructure.

## AWS handoff

The existing [SAM template](template.yaml) describes an asynchronous path. Do not expose the job routes publicly before implementing authentication and owner checks. Search for `AWS handoff` in the source.

| Location | Connection to make later |
| --- | --- |
| [Frontend client](frontend/src/client.js) | Add an authenticated job client. Create a job, upload with the returned headers, poll with a deadline, handle FAILED and expiry, then map the job result into the UI contract. |
| [Intake](serverless/handlers/create_job.py) and [lookup](serverless/handlers/get_job.py) | Authenticate callers, store the owner at intake and verify ownership on every lookup. Enforce upload size and prevent replacement after submission. |
| [Job state](serverless/shared/aws.py) | Configure the execution roles, S3, DynamoDB, SQS and dead-letter queues. Verify retry limits, expiry, conditional writes and duplicate delivery in an isolated account. |
| [Providers](backend/app/providers.py) and [queued inference](serverless/shared/ai.py) | Confirm model access, region, data policy, timeouts and cost limits before enabling Bedrock. The synchronous adapter and the queued path are independent. |
| [Reader](backend/app/extractors.py) | Add optional OCR before classification if scanned documents are required. |

The queued path has a separate 100,000-character model context guard. Reconcile its rules and schema with the local pipeline before switching traffic. Configure CORS for the intended origins, test access isolation, retries and dead-letter recovery, and verify that logs exclude document content. A live AWS acceptance run is still required. Setting a cloud endpoint alone will not switch the UI to the asynchronous protocol.

[MIT license](LICENSE) · [Security policy](SECURITY.md)
