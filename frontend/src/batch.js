import { checkFile, processDocument } from './client.js'

export const MAX_FILES = 25
export const CONCURRENCY = 3

export function prepare(id, file, health) {
  const error = checkFile(file, health)
  return { id, file, error, status: error ? 'Rejected' : 'Ready' }
}

// A worker takes the next file as soon as its current request finishes.
// Keep identity independent of file name, job ID and completion order.
export async function processBatch(items, health, update, process = processDocument) {
  let cursor = 0
  async function worker() {
    while (cursor < items.length) {
      const { id, file } = items[cursor++]
      update(id, { status: 'Processing', error: '', stage: '' })
      try {
        const result = await process(health, file, undefined, (stage) => update(id, { stage }))
        const review = result.pipeline.agent3_validation.human_review_required
        update(id, { result, stage: '', status: review ? 'Review' : 'Passed' })
      } catch (error) {
        update(id, {
          stage: '',
          status: 'Failed',
          error: error.message || 'Could not process file.',
        })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, CONCURRENCY) }, worker))
}
