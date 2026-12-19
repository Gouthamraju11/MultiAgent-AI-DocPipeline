import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createJobClient } from '../src/jobs.js'
import { processDocument, LOCAL } from '../src/client.js'
import { EXAMPLES } from '../src/examples.js'

const options = {
  endpoint: 'https://jobs.example/jobs',
  origin: 'https://uploads.example',
  token: async () => 'test',
  pause: async () => {},
}
const file = new File([EXAMPLES.invoice], 'invoice.txt', { type: 'text/plain' })
const intake = {
  job_id: 'a'.repeat(32),
  upload_url: options.origin + '/signed',
  upload_headers: {
    'If-None-Match': '*',
    'Content-Type': 'text/plain',
    'x-amz-server-side-encryption': 'AES256',
  },
  max_upload_bytes: 10485760,
}
const health = () => ({ mode: 'queued', process: createJobClient(options) })

test('queued upload uses separate credentials and resumes polling after a lost response', async (t) => {
  const { pipeline: p } = await processDocument(LOCAL, null, EXAMPLES.invoice)
  const replies = [
    Response.json(intake),
    new Response(null, { status: 200 }),
    Response.json({ job_id: intake.job_id, status: 'EXTRACTION_QUEUED' }),
    new Response(null, { status: 503 }),
    Response.json({
      job_id: intake.job_id,
      status: 'COMPLETE',
      created_at: 2,
      updated_at: 7,
      classification: p.agent1_classification,
      extraction: p.agent2_extraction,
      validation: p.agent3_validation,
    }),
  ]
  const fetch = t.mock.method(globalThis, 'fetch', async () => replies.shift())
  const session = health()
  await assert.rejects(processDocument(session, file), /503/)
  const result = await processDocument(session, file)
  assert.equal(result.job_id, intake.job_id)
  assert.deepEqual(result.pipeline, p)
  assert.equal(result.processing_time_ms, 5000)
  const calls = fetch.mock.calls.map((c) => c.arguments)
  assert.deepEqual(
    calls.map(([, r]) => r.method),
    ['POST', 'PUT', 'GET', 'GET', 'GET']
  )
  assert.equal(calls[0][1].headers.Authorization, 'Bearer test')
  assert.equal(JSON.parse(calls[0][1].body).size_bytes, file.size)
  assert.equal(calls[1][1].headers.Authorization, undefined)
  assert.equal(calls[1][1].credentials, 'omit')
  assert.equal(calls[1][1].body, file)
})

test('rejects untrusted upload URLs and missing identity before sharing data', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ...intake, upload_url: 'https://other.example/signed' })
  )
  await assert.rejects(createJobClient({ ...options, token: () => '' })(file), /Sign in/)
  assert.equal(fetch.mock.callCount(), 0)
  await assert.rejects(processDocument(health(), file), /Invalid upload/)
  assert.equal(fetch.mock.callCount(), 1)
  assert.throws(() => createJobClient({ ...options, endpoint: 'http://jobs.example/jobs' }))
})

test('lost PUT response retries the same signed slot and rejects mismatched results', async (t) => {
  const replies = [
    Response.json(intake),
    new Response(null, { status: 502 }),
    new Response(null, { status: 412 }),
    Response.json({ job_id: 'different', status: 'COMPLETE' }),
  ]
  const fetch = t.mock.method(globalThis, 'fetch', async () => replies.shift())
  const session = health()
  await assert.rejects(processDocument(session, file), /502/)
  await assert.rejects(processDocument(session, file), /another job/)
  assert.equal(fetch.mock.calls.filter((c) => c.arguments[1].method === 'POST').length, 1)
})
