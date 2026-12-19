// AWS handoff: supply the authenticated jobs endpoint, exact signed upload origin
// and a short-lived token callback from the host's sign-in session. No credentials
// belong in Vite environment variables or browser storage.
const endpoint = import.meta.env?.VITE_JOBS_ENDPOINT
const origin = import.meta.env?.VITE_UPLOAD_ORIGIN
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let configured
export function configuredJobs() {
  if (configured) return configured
  if (!endpoint && !origin) return null
  const process = createJobClient({
    endpoint,
    origin,
    token: () => globalThis.docPipelineAccessToken?.(),
  })
  configured = {
    mode: 'queued',
    llm_provider: 'Queued model',
    max_upload_mb: 10,
    extensions: ['pdf', 'docx', 'xlsx', 'xls', 'txt', 'md', 'csv', 'json'],
    process,
  }
  return configured
}

function https(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Invalid job configuration.')
  return url
}

export function createJobClient({ endpoint, origin, token, pause = wait, timeout = 600000 }) {
  const jobs = https(endpoint)
  if (jobs.search || https(origin).origin !== origin) throw new Error('Invalid job configuration.')
  const base = jobs.href.replace(/\/$/, '')
  const sessions = new WeakMap()

  async function request(path, body) {
    const access = await token()
    if (typeof access !== 'string' || !access.trim())
      throw new Error('Sign in to process documents.')
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: 'Bearer ' + access,
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
    })
    if (!response.ok)
      throw new Error(
        response.status === 404
          ? 'Job unavailable or expired.'
          : 'Job service returned HTTP ' + response.status + '.'
      )
    return response.json()
  }

  return async function process(file, progress = () => {}) {
    let job = sessions.get(file)
    if (!job) {
      const created = await request('', {
        filename: file.name,
        content_type: file.type || 'application/octet-stream',
        size_bytes: file.size,
      })
      if (
        !/^[a-f0-9]{32}$/.test(created.job_id) ||
        https(created.upload_url).origin !== origin ||
        created.upload_headers?.['If-None-Match'] !== '*' ||
        created.upload_headers?.['Content-Type'] !== (file.type || 'application/octet-stream') ||
        created.upload_headers?.['x-amz-server-side-encryption'] !== 'AES256' ||
        !Number.isSafeInteger(created.max_upload_bytes) ||
        created.max_upload_bytes < file.size
      )
        throw new Error('Invalid upload instructions.')
      job = { id: created.job_id, upload: created.upload_url, headers: created.upload_headers }
      sessions.set(file, job)
    }
    if (job.upload) {
      progress('Uploading')
      // Repeating a PUT after an interrupted response cannot replace an existing file.
      const uploaded = await fetch(job.upload, {
        method: 'PUT',
        body: file,
        signal: AbortSignal.timeout(90000),
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        headers: {
          'Content-Type': job.headers['Content-Type'],
          'If-None-Match': '*',
          'x-amz-server-side-encryption': 'AES256',
        },
      })
      if (!uploaded.ok && uploaded.status !== 412) {
        if (uploaded.status === 403) sessions.delete(file)
        throw new Error('File upload failed (HTTP ' + uploaded.status + ').')
      }
      delete job.upload
      delete job.headers
    }
    const deadline = Date.now() + timeout
    let interval = 1000
    while (Date.now() < deadline) {
      const data = await request('/' + job.id)
      if (data.job_id !== job.id) throw new Error('The result belongs to another job.')
      if (data.status === 'COMPLETE') {
        return {
          status: 'complete',
          job_id: job.id,
          llm_provider: 'Queued model',
          processing_time_ms: (data.updated_at - data.created_at) * 1000,
          pipeline: {
            agent1_classification: data.classification,
            agent2_extraction: data.extraction,
            agent3_validation: data.validation,
          },
        }
      }
      if (data.status === 'FAILED') {
        sessions.delete(file)
        throw new Error('Job ' + job.id + ' failed. Retry starts a new job.')
      }
      if (
        !/^(AWAITING_UPLOAD|EXTRACTION_QUEUED|VALIDATION_QUEUED|(CLASSIFY|EXTRACT|VALIDATE)_(RUNNING|RETRYING))$/.test(
          data.status
        )
      )
        throw new Error('Unknown job status.')
      progress(data.status.toLowerCase().replaceAll('_', ' '))
      await pause(interval)
      interval = Math.min(5000, interval * 1.5)
    }
    throw new Error('Job ' + job.id + ' is still pending. Retry to resume polling.')
  }
}
