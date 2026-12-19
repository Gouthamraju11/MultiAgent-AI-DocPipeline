import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EXAMPLES } from '../src/examples.js'
import { LOCAL, checkFile, processDocument, getHealth } from '../src/client.js'

for (const [type, source] of Object.entries(EXAMPLES)) {
  test(`browser preview classifies ${type} and requires review`, async () => {
    const { pipeline } = await processDocument(LOCAL, null, source)
    assert.equal(pipeline.agent1_classification.doc_type, type)
    assert.equal(pipeline.agent3_validation.human_review_required, true)
    assert.deepEqual(pipeline.agent3_validation.issues, [])
  })
}

test('browser preview never uploads a document', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'))
  for (const [name, content] of [
    ['one.TXT', EXAMPLES.invoice],
    ['one.md', '# INVOICE\n**Vendor:** Atlas\nInvoice Number: 1\nTotal: $2'],
    ['one.json', '{"vendor":"Atlas","invoice_number":"1","total_amount":"$2"}'],
    ['one.csv', 'vendor,invoice_number,total_amount\nAtlas,1,$2'],
  ]) {
    const data = await processDocument(LOCAL, new File([content], name))
    assert.equal(data.pipeline.agent1_classification.doc_type, 'invoice')
    assert.ok(data.pipeline.agent2_extraction.vendor)
    assert.equal(data.pipeline.agent3_validation.human_review_required, true)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('preview does not borrow values from adjacent fields', async () => {
  const response = await processDocument(
    LOCAL,
    null,
    'INVOICE\nVendor:\nInvoice Number:\nTotal Due: $25'
  )
  const fields = response.pipeline.agent2_extraction
  assert.equal(fields.vendor, null)
  assert.equal(fields.invoice_number, null)
})

test('invalid or oversized browser input fails visibly', async () => {
  for (const [name, content] of [
    ['a.txt', new Uint8Array([0xff])],
    ['a.txt', 'x'.repeat(200001)],
    ['a.txt', '   '],
    ['a.pdf', 'fake'],
    ['a.docx', 'fake'],
    ['a.csv', 'a,b\n1,2\n3,4'],
    ['a.json', '[{}]'],
    ['a.json', '{broken'],
    ['a.txt', 'binary\0content'],
  ])
    await assert.rejects(processDocument(LOCAL, new File([content], name)))
  assert.match(checkFile({ name: 'file.txt', size: 1048577 }, { max_upload_mb: 1 }), /limit/)
  assert.match(checkFile({ name: 'file.txt', size: 0 }, LOCAL), /empty/)
})

test('rejects a static HTML fallback or incomplete API response', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('<html>'))
  await assert.rejects(getHealth(), /JSON/)
  fetch.mock.mockImplementation(async () => Response.json({ status: 'ok' }))
  await assert.rejects(getHealth(), /health/)
  await assert.rejects(processDocument({}, null, EXAMPLES.invoice), /Incomplete/)
})

test('API failure never silently reroutes the same input', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('offline')
  })
  await assert.rejects(processDocument({}, null, EXAMPLES.invoice), /Connection lost/)
  assert.equal(fetch.mock.callCount(), 1)
  fetch.mock.mockImplementation(async () =>
    Response.json({ detail: 'Unreadable document' }, { status: 422 })
  )
  await assert.rejects(processDocument({}, new File(['broken'], 'file.pdf')), /Unreadable/)
})

test('client rejects contradictory approvals and malformed metadata', async (t) => {
  const body = await processDocument(LOCAL, null, EXAMPLES.invoice)
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(body))
  body.pipeline.agent3_validation.valid = true
  await assert.rejects(processDocument({}, null, EXAMPLES.invoice), /Incomplete/)
  body.pipeline.agent3_validation.valid = false
  body.pipeline.agent1_classification.confidence = 2
  await assert.rejects(processDocument({}, null, EXAMPLES.invoice), /Incomplete/)
  fetch.mock.mockImplementation(async () =>
    Response.json({
      mode: 'demo',
      status: 'ok',
      llm_provider: 'Rules',
      max_upload_mb: 1,
      browser: true,
    })
  )
  assert.equal((await getHealth()).browser, undefined)
})
