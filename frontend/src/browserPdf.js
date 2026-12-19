import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

GlobalWorkerOptions.workerSrc = workerUrl

export async function readPdf(bytes) {
  const task = getDocument({
    data: bytes,
    isEvalSupported: false,
    useSystemFonts: false,
    stopAtErrors: true,
  })
  try {
    const pdf = await task.promise
    if (pdf.numPages > 250) throw new Error('PDFs are limited to 250 pages.')
    let text = ''
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number)
      const content = await page.getTextContent()
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue
        text += item.str + (item.hasEOL ? '\n' : '')
        if (text.length > 200000) throw new Error('PDF text exceeds the document limit.')
      }
      text += '\n'
      page.cleanup()
    }
    if (!text.trim()) throw new Error('No selectable text found. Scanned PDFs require OCR.')
    return text
  } catch (error) {
    if (error.name === 'PasswordException') throw new Error('Encrypted PDFs are not supported.')
    if (error.name === 'Error') throw error
    throw new Error('Could not read PDF. Check the format or reconnect the API.')
  } finally {
    await task.destroy()
  }
}
