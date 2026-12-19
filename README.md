# Multi-Agent AI Document Pipeline

A document-processing workspace that classifies business documents, extracts structured fields and validates results through three specialized processing stages. Built with Python, FastAPI and React, with an optional event-driven AWS deployment path.

## Project highlights

- **Mixed-format batch processing:** upload up to 25 documents with three concurrent client workers and independent failure handling.
- **Business document support:** PDF, Word, Excel, TXT, Markdown, JSON and CSV, subject to the format restrictions below.
- **Three-stage pipeline:** classification, schema-specific extraction and business-rule validation with human-review flags.
- **Interactive workspace:** inspect source documents, track individual processing results, retry failures and export structured JSON.
- **Cloud-ready workflow:** optional Amazon Bedrock model integration, Lambda workers, SQS queues and dead-letter queues, DynamoDB conditional writes, S3 uploads and API Gateway, provisioned through AWS SAM/CloudFormation.
- **Offline-first development:** no AWS account, API key or paid model is required for the default Docker application.

## Architecture

```mermaid
flowchart TD
    UI[React batch workspace] --> API[FastAPI local API]
    API --> C[Classifier]
    C --> E[Extractor]
    E --> V[Validator]
    V --> R[Structured result and review decision]
    R --> UI
```

The optional cloud workflow uses a different transport and persistence layer:

```mermaid
flowchart TD
    UI[Authenticated workspace] --> GW[API Gateway jobs API]
    GW --> S3[Signed S3 upload]
    S3 --> Q1[Classification queue]
    Q1 --> L1[Classifier Lambda]
    L1 --> Q2[Extraction queue]
    Q2 --> L2[Extractor Lambda]
    L2 --> Q3[Validation queue]
    Q3 --> L3[Validator Lambda]
    L1 & L2 & L3 --> DB[DynamoDB job state]
    L1 & L2 & L3 --> M[Bedrock model]
    Q1 --> D1[Classification DLQ]
    Q2 --> D2[Extraction DLQ]
    Q3 --> D3[Validation DLQ]
    GW --> DB
```

**Deployment status:** The local application and offline cloud workflow tests are implemented. Live AWS deployment, identity-provider integration and cloud acceptance testing remain outstanding. Local parallel processing does not use SQS, and deterministic mode does not call an LLM.

## Run locally

Install and start Docker Desktop (or Docker Engine with Compose). Clone the repository and run from its root.

```bash
git clone https://github.com/Gouthamraju11/MultiAgent-AI-DocPipeline.git
cd MultiAgent-AI-DocPipeline
docker compose up --build
```

Open [the workspace](http://127.0.0.1:8080). Choose **Load sample → Mixed batch (7 files)** and then **Process 7 documents**. Select any row to inspect its fields. **Export batch** preserves input order and includes file names, statuses and errors. For one file, choose **Load sample → Invoice** and **Process document**. Look for invoice number `NS-2048`, a total of `$945.00` and **Validation passed**. Delete the vendor value and run again. The result should require review. **Export JSON** includes the review decision.

To stop the application, press Ctrl+C and run `docker compose down`. If the workspace does not open, check `docker compose ps` and `docker compose logs --tail=100`.

### Batch behavior

- Drag or select up to 25 files. **Add files** appends to the current batch. An oversized selection leaves the queue untouched. Equal names remain separate.
- Three workers submit one file per request. Each worker picks up the next file when it finishes. The local API runs synchronous stages in its thread pool. Only the separately configured queued path uses SQS.
- Invalid files stay visible with a reason. Pending files run first. Retry one failed row or use **Retry failed**. Completed rows are preserved. A review decision counts as a processed document.
- Keep the tab open until processing finishes. Local queue state lives in memory. Resetting the batch or refreshing removes it. Exports can contain private data.

### Development setup

Use Python 3.12 and Node.js 22.12 or newer. From the repository root, start the API in the first terminal.

```bash
python3.12 -m venv .venv
source .venv/bin/activate
make install
make run-api
```

In a second terminal, run `make run-ui`. Open [the development workspace](http://localhost:5173) and [API documentation](http://127.0.0.1:8000/docs). Vite forwards `/api` to the backend. If you use a different server, configure `VITE_PROXY_TARGET` or set `VITE_API_URL` in `frontend/.env.local` and allow the UI origin in `CORS_ORIGINS`.

If the initial health check fails, the UI identifies itself as **Browser only**. The browser reads selectable PDF text, DOCX paragraphs and tables, simple XLSX worksheets, pasted text, UTF-8 TXT, Markdown, JSON and unquoted CSV on device. Preview uses the bundled PDF.js worker. Browser Excel previews show raw cell values, so formatted dates and currencies may differ. Every preview requires human review. Select **Reconnect** to check the API again. A failed submission never automatically switches provider and resubmits the document.

## Document contract

The local API accepts one document per request. The UI discovers the installed formats from the health response. Supported types are invoice, receipt, contract, form, report, letter and résumé. Ambiguous inputs can return `unknown`.

| Input | Rules |
| --- | --- |
| Text, TXT, MD | At least 10 characters after trimming and at most 200,000 before trimming. Use UTF-8 for files. |
| PDF | Up to 250 pages with selectable text. Encrypted and image-only files require preprocessing. |
| DOCX | Includes paragraphs and table rows. Expanded archive limit of 40 MiB and 2,000 entries. |
| DOC | Binary Word. Docker includes Antiword. Native macOS can use textutil. On other hosts install Antiword or save as DOCX. Legacy DOC is unavailable in the browser preview and queued deployment. |
| XLSX, XLS | One populated worksheet. Use a header and one record, a two-column field/value table, or single-column text. For ambiguous two-column input include the field/value header. Split multiple invoices into separate files. XLSX formulas and errors must be replaced with values. XLS uses cached values. Up to 5,000 rows, 128 columns and 50,000 cells in the API. XLS requires the API. |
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

The default configuration stays local. The deployment path has offline tests and requires live acceptance in an isolated AWS account.

1. Configure an identity provider. Supply its HTTPS issuer, audience, the exact UI origin and an accessible Bedrock model as SAM parameters. Use an authorized test account to validate the template, build for Python 3.12 arm64 and deploy through CloudFormation. Keep runtime credentials in execution roles.
2. Point the frontend build at the HTTPS API Gateway jobs route with `VITE_JOBS_ENDPOINT` (including `/jobs`) and the exact regional HTTPS S3 origin with `VITE_UPLOAD_ORIGIN` (no path or trailing slash). The host application must supply `globalThis.docPipelineAccessToken` as an async function returning the current user's short-lived JWT. Do not embed credentials in frontend variables. Rebuild after configuration changes.
3. The client creates a job with filename, content type and size, uploads directly with the signed headers and polls the owner-scoped job URL. An interrupted poll resumes on retry in the same tab. An explicit retry of a terminal failure creates a new job. The ten-minute polling deadline does not cancel an existing job.
4. Test anonymous access, cross-owner reads, replacement attempts, signed length, CORS, model permissions, concurrent deliveries, alarms and a failed handoff. Configure alarm recipients, cost limits, operator access, retention and throttles. Confirm logs and traces exclude document text and credentials. The queued extractor is limited to 100,000 characters. Its business rules differ from the local rules. Verify them against your documents before switching traffic.

### Failure recovery

Each worker receives one SQS message per invocation. Independent invocations can overlap. The job stores a conditional revision, a 135-second stage lease and completed message IDs. The stage output and pending handoff share one write. If sending fails, delivery resumes at the handoff. A crash between sending and recording acknowledgment may send another message. Downstream claims protect completed work. A crash before saving model output can still incur another model call.

Each source queue has a dedicated DLQ after four receives. The document and job expire after seven days, earlier than the queue retention period. Resolve failures within the document lifetime. To isolate a failed document from an exported SQS receive response, run the offline helper with the stage, message ID and job ID.

```bash
python serverless/replay.py --stage classify --message-id "$MESSAGE_ID" --job-id "$JOB_ID" < received.json > body.json
```

Choose `classify`, `extract` or `validate` to match the source queue. The helper only prepares the message body. After correcting the cause, an authorized operator can send it to that stage's source queue and verify completion and the audit trail. Preserve the original DLQ message until every affected document is accounted for. Protect and remove temporary exports when finished.

[MIT license](LICENSE) · [Security policy](SECURITY.md)
