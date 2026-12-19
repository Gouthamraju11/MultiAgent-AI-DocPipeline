import { Unzip, UnzipInflate } from 'fflate'

const limit = 12 * 1024 * 1024
const nodes = (element, tag) => Array.from(element.getElementsByTagNameNS('*', tag))
const text = (element) =>
  nodes(element, 't')
    .map((t) => t.textContent)
    .join('')
    .trim()

// Inflate in small increments. A ZIP header alone cannot bound the expanded data.
function xmlParts(bytes, pattern) {
  const parts = new Map()
  let used = 0
  let count = 0
  const unzip = new Unzip((file) => {
    if (++count > 2000 || /vbaProject\.bin$/i.test(file.name))
      throw new Error('Unsupported Office archive.')
    if (!pattern.test(file.name)) return
    if (parts.has(file.name)) throw new Error('Duplicate Office document part.')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let xml = ''
    file.ondata = (error, chunk, final) => {
      if (error) throw error
      used += chunk.length
      if (used > limit) throw new Error('Office preview is too large. Reconnect the API.')
      xml += decoder.decode(chunk, { stream: !final })
      if (!final) return
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Unsupported Office XML.')
      const doc = new DOMParser().parseFromString(xml, 'application/xml')
      if (nodes(doc, 'parsererror').length) throw new Error('Invalid Office XML.')
      parts.set(file.name, doc)
    }
    file.start()
  })
  unzip.register(UnzipInflate)
  for (let i = 0; i < bytes.length; i += 4096)
    unzip.push(bytes.subarray(i, i + 4096), i + 4096 >= bytes.length)
  return parts
}

function word(bytes) {
  const doc = xmlParts(bytes, /^word\/document\.xml$/).get('word/document.xml')
  const body = doc && nodes(doc, 'body')[0]
  if (!body) throw new Error('Could not read DOCX. Check the format and password protection.')
  const lines = []
  for (const block of body.children) {
    if (block.localName === 'p') lines.push(text(block))
    if (block.localName === 'tbl') {
      for (const row of nodes(block, 'tr')) {
        const cells = nodes(row, 'tc').map(text)
        lines.push(cells.join(cells.length === 2 ? ': ' : ' | '))
      }
    }
  }
  return lines.join('\n')
}

function excel(bytes) {
  const parts = xmlParts(bytes, /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/)
  const shared = parts.get('xl/sharedStrings.xml')
  const strings = shared ? nodes(shared, 'si').map(text) : []
  const rows = []
  let size = 0
  for (const [name, sheet] of parts) {
    if (!name.startsWith('xl/worksheets/')) continue
    const prior = rows.length
    for (const row of nodes(sheet, 'row')) {
      const cells = []
      for (const cell of nodes(row, 'c')) {
        const type = cell.getAttribute('t')
        const column = cell.getAttribute('r')?.match(/^[A-Z]+/)?.[0]
        if (!column || column.length > 2 || nodes(cell, 'f').length || type === 'e')
          throw new Error('Use a simple Excel table with values instead of formulas or errors.')
        const index = [...column].reduce((v, c) => v * 26 + c.charCodeAt(0) - 64, 0) - 1
        if (index >= 128 || cells[index] !== undefined)
          throw new Error('Invalid or oversized worksheet.')
        const raw = nodes(cell, 'v')[0]?.textContent
        const value = type === 's' ? strings[raw] : type === 'inlineStr' ? text(cell) : raw || ''
        if (value === undefined || /[\r\n]/.test(value)) throw new Error('Invalid Excel value.')
        size += value.length
        if (size > 200000 || rows.length >= 5000)
          throw new Error('Excel preview exceeds the document limit.')
        cells[index] = value.trim()
      }
      if (cells.some(Boolean)) rows.push(cells)
    }
    if (prior && rows.length > prior) throw new Error('Upload one populated worksheet per file.')
  }
  if (!rows.length)
    throw new Error('No readable worksheet. Check the format and password protection.')
  const width = Math.max(...rows.map((row) => row.length))
  if (width === 1) return rows.map((row) => row[0]).join('\n')
  const [header, values] = rows
  const pairs =
    header.join(',').toLowerCase() === 'field,value'
      ? rows.slice(1)
      : rows.length === 2 &&
        (width > 2 ||
          /^(total|invoice[ _]number|total[ _]amount|amount|date|value|merchant)$/i.test(header[1]))
      ? Array.from({ length: width }, (_, i) => [header[i], values[i]])
      : rows
  const labels = new Set()
  return pairs
    .map(([key, value, ...rest]) => {
      const label = key?.replace(/:$/, '').replaceAll('_', ' ').trim()
      if (!label || label.includes(':') || rest.some(Boolean) || labels.has(label.toLowerCase()))
        throw new Error('Use one Excel record or unique field/value rows.')
      labels.add(label.toLowerCase())
      return value ? label + ': ' + value : label
    })
    .join('\n')
}

export function readOffice(bytes, extension) {
  try {
    return extension === 'docx' ? word(bytes) : excel(bytes)
  } catch (error) {
    if (error.code || error instanceof TypeError)
      throw new Error('Could not read Office document. Check the format and password protection.')
    throw error
  }
}
