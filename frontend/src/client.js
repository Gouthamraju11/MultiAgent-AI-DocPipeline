import { configuredJobs } from './jobs.js'
import { readOffice } from './browserOffice.js'
import { processInBrowser } from './browserPipeline.js'

export const API = (import.meta.env?.VITE_API_URL || '/api').replace(/\/$/, '')
export const LOCAL = { browser: true, llm_provider: 'Browser only', max_upload_mb: 10 }
export const MAX_CHARS = 200000

export function extensions(health) {
  const text = ['txt', 'md', 'json', 'csv']
  const formats = ['pdf', 'docx', 'xlsx', 'doc', 'xls', ...text]
  if (health?.browser) return ['pdf', 'docx', 'xlsx', ...text]
  return formats.filter((ext) =>
    health?.extensions ? health.extensions.includes(ext) : !['doc', 'xls', 'xlsx'].includes(ext)
  )
}

export function checkFile(file, health) {
  const ext = file.name.match(/\.([^.]+)$/)?.[1].toLowerCase()
  if (!extensions(health).includes(ext)) {
    if (ext === 'doc' || ext === 'xls')
      return 'Reconnect the full API or save the file as DOCX or XLSX.'
    return 'Unsupported file type. Choose a listed format.'
  }
  if (!file.size) return 'This file is empty. Choose a document with readable text.'
  if (file.size > (health?.max_upload_mb ?? 10) * 1024 ** 2) return 'File exceeds the upload limit.'
  return ''
}

async function request(path, options, timeout = 90000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const response = await fetch(API + path, {
      ...options,
      signal: controller.signal,
      cache: 'no-store',
    })
    const data = await response.json().catch(() => null)
    if (!response.ok) {
      if (typeof data?.detail === 'string') throw new Error(data.detail)
      if (response.status === 413) throw new Error('The document exceeds the server size limit.')
      throw new Error(`Request failed (HTTP ${response.status}). Try again.`)
    }
    if (!data) throw new Error('The API did not return JSON.')
    return data
  } catch (error) {
    if (error.name === 'AbortError')
      throw new Error('Processing timed out. Check the provider before retrying.')
    if (error instanceof TypeError) throw new Error('Connection lost. Check the API and try again.')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export async function getHealth() {
  const queued = configuredJobs()
  if (queued) return queued
  const data = await request('/health', {}, 5000)
  if (
    data.status !== 'ok' ||
    !['demo', 'llm'].includes(data.mode) ||
    typeof data.llm_provider !== 'string' ||
    !Number.isInteger(data.max_upload_mb) ||
    data.max_upload_mb < 1
  ) {
    throw new Error('Unexpected API health response.')
  }
  return {
    ...(Array.isArray(data.extensions) && { extensions: data.extensions }),
    llm_provider: data.llm_provider,
    mode: data.mode,
    max_upload_mb: data.max_upload_mb,
  }
}

function validateResponse(data) {
  const stages = data?.pipeline
  const type = stages?.agent1_classification
  const fields = stages?.agent2_extraction
  const quality = stages?.agent3_validation
  const types = ['invoice', 'contract', 'receipt', 'form', 'report', 'letter', 'resume', 'unknown']
  const confidence = (number) => Number.isFinite(number) && number >= 0 && number <= 1
  const strings = (list) => Array.isArray(list) && list.every((value) => typeof value === 'string')
  if (
    data?.status !== 'complete' ||
    typeof data.job_id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(data.job_id) ||
    typeof data.llm_provider !== 'string' ||
    !types.includes(type?.doc_type) ||
    typeof type.reasoning !== 'string' ||
    !confidence(type.confidence) ||
    !confidence(quality?.confidence) ||
    !fields ||
    typeof fields !== 'object' ||
    Array.isArray(fields) ||
    typeof quality?.valid !== 'boolean' ||
    typeof quality.human_review_required !== 'boolean' ||
    !strings(quality.issues) ||
    !strings(quality.warnings) ||
    (quality.review_reason != null && typeof quality.review_reason !== 'string') ||
    !Number.isInteger(data.processing_time_ms) ||
    data.processing_time_ms < 0 ||
    (quality.valid &&
      (type.doc_type === 'unknown' ||
        quality.issues.length > 0 ||
        quality.human_review_required)) ||
    (!quality.valid && !quality.human_review_required)
  ) {
    throw new Error('Incomplete pipeline response. Check the API version and retry.')
  }
  return data
}

export async function processDocument(health, file, text, progress) {
  if (file) {
    const error = checkFile(file, health)
    if (error) throw new Error(error)
  }
  if (health.browser) {
    let source = text
    if (file) {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const ext = file.name.split('.').pop().toLowerCase()
      if (ext === 'pdf') {
        const { readPdf } = await import('./browserPdf.js')
        source = await readPdf(bytes)
      } else if (ext === 'docx' || ext === 'xlsx') source = readOffice(bytes, ext)
      else {
        try {
          source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        } catch {
          throw new Error('Choose a readable UTF-8 file.')
        }
      }
    }
    return processInBrowser(source, file?.name.split('.').pop().toLowerCase())
  }
  if (health.mode === 'queued') {
    const source = file || new File([text], 'document.txt', { type: 'text/plain' })
    return validateResponse(await health.process(source, progress))
  }
  const body = file ? new FormData() : JSON.stringify({ text })
  if (file) body.append('file', file)
  const data = await request(file ? '/process' : '/process-text', {
    method: 'POST',
    body,
    headers: file ? {} : { 'Content-Type': 'application/json' },
  })
  return validateResponse(data)
}
