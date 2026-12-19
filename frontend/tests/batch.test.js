import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepare, processBatch } from '../src/batch.js'
import { LOCAL, extensions } from '../src/client.js'

test('bounded workers keep identities across failures and out-of-order completions', async () => {
  const items = Array.from({ length: 8 }, (_, id) =>
    prepare(id, new File([String(id)], 'same.pdf'), LOCAL)
  )
  let active = 0,
    peak = 0
  const completed = []
  const releases = []
  const work = processBatch(
    items,
    LOCAL,
    (id, patch) => {
      if (patch.status !== 'Processing') completed.push(id)
      Object.assign(items[id], patch)
    },
    async (_, file) => {
      active++
      peak = Math.max(peak, active)
      const id = Number(await file.text())
      if (id < 3)
        await new Promise((resolve) => {
          releases[id] = resolve
        })
      active--
      if (id === 2) throw new Error('Broken PDF')
      return { id, pipeline: { agent3_validation: { human_review_required: id === 3 } } }
    }
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(active, 3)
  releases[2]()
  await new Promise((resolve) => setImmediate(resolve))
  releases[0]()
  releases[1]()
  await work
  assert.equal(peak, 3)
  assert.equal(completed[0], 2)
  assert.equal(items[2].error, 'Broken PDF')
  assert.equal(items[3].status, 'Review')
  assert.equal(items[1].status, 'Passed')
  for (const row of items.filter((i) => i.id !== 2)) assert.equal(row.result.id, row.id)
})

test('picker only offers formats available in the current mode', () => {
  assert.deepEqual(extensions(LOCAL).slice(0, 3), ['pdf', 'docx', 'xlsx'])
  assert.deepEqual(extensions({ extensions: ['pdf', 'doc', 'xls'] }), ['pdf', 'doc', 'xls'])
  assert.equal(prepare(1, new File([], 'empty.pdf'), LOCAL).status, 'Rejected')
  assert.match(prepare(2, new File(['doc'], 'old.doc'), LOCAL).error, /DOCX/)
})
