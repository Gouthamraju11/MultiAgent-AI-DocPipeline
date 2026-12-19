import { test, expect } from 'playwright/test'
import { readFile } from 'node:fs/promises'
import { EXAMPLES } from '../src/examples.js'

const run = (page) => page.getByRole('button', { name: 'Process document' })
const sample = (page) => page.getByLabel('Load sample')
const input = (page) => page.getByLabel('Choose document')

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.getByText('API connected · Rules')).toBeVisible()
})

for (const type of Object.keys(EXAMPLES)) {
  test(`sample ${type} through the API and JSON download`, async ({ page }) => {
    await sample(page).selectOption(type)
    const response = page.waitForResponse((r) => r.url().endsWith('/api/process-text'))
    await run(page).click()
    const body = await (await response).json()
    expect(body.pipeline.agent1_classification.doc_type).toBe(type)
    await expect(page.getByText('Validation passed')).toBeVisible()
    await page.getByRole('button', { name: 'JSON', exact: true }).click()
    expect(JSON.parse(await page.locator('pre').innerText())).toEqual(body)
    const downloaded = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export JSON' }).click()
    const file = await downloaded
    expect(file.suggestedFilename()).toBe(`docpipeline-${body.job_id}.json`)
    expect(JSON.parse(await readFile(await file.path(), 'utf8'))).toEqual(body)
    await page.getByRole('button', { name: 'New document' }).click()
    await expect(run(page)).toBeDisabled()
    await expect(page.getByText('Results', { exact: true })).toHaveCount(0)
  })
}

test('upload validation, server error, retry, removal and replacement', async ({ page }) => {
  for (const [name, buffer, error] of [
    ['file.exe', Buffer.from('hello'), 'Unsupported'],
    ['empty.txt', Buffer.alloc(0), 'empty'],
    ['large.txt', Buffer.alloc(1048577), 'limit'],
    ['broken.pdf', Buffer.from('broken'), 'Could not read'],
  ]) {
    await input(page).setInputFiles({ name, buffer, mimeType: 'application/octet-stream' })
    if (name.endsWith('.pdf')) await run(page).click()
    await expect(page.getByRole('alert')).toContainText(error)
    await page.getByRole('button', { name: 'Remove file' }).click()
  }
  await input(page).setInputFiles({
    name: 'document.txt',
    buffer: Buffer.from(EXAMPLES.invoice),
    mimeType: 'text/plain',
  })
  await run(page).click()
  await expect(page.getByText('NS-2048')).toBeVisible()
  await page.getByRole('button', { name: 'Remove file' }).click()
  await expect(page.getByText('NS-2048')).toHaveCount(0)
  await expect(run(page)).toBeDisabled()
})

test('unknown and incomplete inputs require review, edits invalidate output', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.getByRole('button', { name: 'Paste text' }).click()
  const source = page.getByLabel('Document text')
  for (const text of [
    'No matching template for this paragraph.',
    'INVOICE\nVendor:\nInvoice Number: I-23\nTotal Due: $90',
  ]) {
    await source.fill(text)
    await run(page).click()
    await expect(page.getByText('Human review required')).toBeVisible()
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    ).toBe(true)
    await source.fill('edit')
    await expect(run(page)).toBeDisabled()
    await expect(page.getByText('Human review required')).toHaveCount(0)
  }
})

test('edits are locked in flight and service loss is explicit', async ({ page }) => {
  await sample(page).selectOption('invoice')
  let release
  const pending = new Promise((resolve) => {
    release = resolve
  })
  await page.route('**/api/process-text', async (route) => {
    await pending
    await route.abort()
  })
  await run(page).click()
  await expect(sample(page)).toBeDisabled()
  await expect(page.getByLabel('Document text')).toBeDisabled()
  release()
  await expect(page.getByRole('alert')).toContainText('Connection lost')
  await page.unroute('**/api/process-text')
  await run(page).click()
  await expect(page.getByText('Validation passed')).toBeVisible()
})

test('browser-only preview and explicit API reconnection', async ({ page }) => {
  await page.route('**/api/health', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  )
  await page.reload()
  await expect(page.getByText(/API unavailable/)).toBeVisible()
  await sample(page).selectOption('contract')
  await run(page).click()
  await expect(page.getByText('Human review required')).toBeVisible()
  await page.unroute('**/api/health')
  await page.getByRole('button', { name: 'Reconnect' }).click()
  await expect(page.getByText('API connected · Rules')).toBeVisible()
  await expect(page.getByText('Human review required')).toHaveCount(0)
  await run(page).click()
  await expect(page.getByText('Validation passed')).toBeVisible()
})

test('three parallel requests, independent retry, rejected file and batch export', async ({
  page,
}) => {
  let unblock
  const gate = new Promise((resolve) => {
    unblock = resolve
  })
  let requests = 0
  await page.route('**/api/process', async (route) => {
    const n = ++requests
    if (n <= 3) await gate
    if (n === 2) return route.abort()
    await route.continue()
  })
  const files = ['invoice', 'receipt', 'report', 'letter'].map((type) => ({
    name: 'same.txt',
    buffer: Buffer.from(EXAMPLES[type]),
    mimeType: 'text/plain',
  }))
  await input(page).setInputFiles([
    ...files,
    { name: 'bad.exe', buffer: Buffer.from('bad'), mimeType: 'application/octet-stream' },
  ])
  await page.getByRole('button', { name: 'Process 4 documents' }).click()
  await expect.poll(() => requests).toBe(3)
  await expect(page.locator('.Processing')).toHaveCount(3)
  await expect(page.locator('.Queued')).toHaveCount(1)
  unblock()
  await expect(page.locator('.Passed')).toHaveCount(3)
  await expect(page.locator('.Rejected')).toHaveCount(1)
  await expect(page.locator('.Failed')).toHaveCount(1)
  await page.getByRole('button', { name: 'Retry failed (1)' }).click()
  await expect(page.locator('.Passed')).toHaveCount(4)
  expect(requests).toBe(5)
  await page.locator('.document').first().click()
  await expect(page.getByText('NS-2048')).toBeVisible()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export batch' }).click()
  const data = JSON.parse(await readFile(await (await download).path(), 'utf8'))
  expect(data.slice(0, 4).map((row) => row.result.pipeline.agent1_classification.doc_type)).toEqual(
    ['invoice', 'receipt', 'report', 'letter']
  )
  expect(data[4].status).toBe('Rejected')
  await page.getByRole('button', { name: 'New batch' }).click()
  await expect(page.locator('.document')).toHaveCount(0)
})

test('offline PDF, Word and Excel previews never upload documents', async ({ page }) => {
  const { execFileSync } = await import('node:child_process')
  const fixtures = JSON.parse(
    execFileSync('python', ['../tests/document_samples.py'], { encoding: 'utf8' })
  )
  let submissions = 0
  await page.route('**/api/health', (route) => route.abort())
  await page.route('**/api/process*', (route) => {
    submissions++
    return route.abort()
  })
  await page.reload()
  await expect(page.locator('.connection')).toContainText('Browser only')
  await page.setViewportSize({ width: 375, height: 812 })
  await input(page).setInputFiles(
    ['pdf', 'docx', 'xlsx'].map((ext, i) => ({
      name: 'sample.' + ext,
      mimeType: 'application/octet-stream',
      buffer: Buffer.from(fixtures[i], 'base64'),
    }))
  )
  await page.getByRole('button', { name: 'Process 3 documents' }).click()
  await expect(page.locator('.Review')).toHaveCount(3, { timeout: 15000 })
  for (const [i, id] of ['A-42', 'A-42', 'ID-145'].entries()) {
    await page.locator('.document').nth(i).click()
    await expect(page.getByText(id, { exact: true })).toBeVisible()
  }
  expect(submissions).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true
  )
})

test('rejects an oversized selection without replacing the current queue', async ({ page }) => {
  const file = {
    name: 'invoice.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(EXAMPLES.invoice),
  }
  await input(page).setInputFiles(file)
  await input(page).setInputFiles(Array(25).fill(file))
  await expect(page.getByRole('alert')).toContainText('No files were added')
  await expect(page.locator('.document')).toHaveCount(1)
  await run(page).click()
  await expect(page.getByText('NS-2048')).toBeVisible()
})

test('one sample action exercises seven independent API jobs', async ({ page }) => {
  await sample(page).selectOption('batch')
  await page.getByRole('button', { name: 'Process 7 documents' }).click()
  await expect(page.locator('.Passed')).toHaveCount(7)
  await expect(page.getByLabel('Batch summary')).toContainText('7Passed')
  await page.locator('.document').nth(2).click()
  await expect(page.getByText('maya.chen@example.com', { exact: true })).toBeVisible()
})
