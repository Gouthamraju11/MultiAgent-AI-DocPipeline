const TYPES = {
  invoice: ['invoice', 'invoice number', 'total due', 'payment terms'],
  contract: ['agreement', 'party a', 'party b', 'governing law', 'termination'],
  receipt: ['receipt', 'merchant', 'subtotal', 'payment:'],
  form: ['form title', 'submission date', 'submitted by'],
  report: ['report', 'executive summary', 'key findings', 'recommendations'],
  letter: ['dear ', 'sincerely', 'subject:'],
  resume: ['resume', 'skills', 'experience', 'education'],
}

const SCHEMAS = {
  invoice: {
    vendor: null,
    invoice_number: null,
    date: null,
    due_date: null,
    total_amount: null,
    line_items: [],
    tax: null,
    payment_terms: null,
  },
  contract: {
    parties: [],
    effective_date: null,
    expiration_date: null,
    governing_law: null,
    key_obligations: [],
    termination_clause: null,
  },
  receipt: {
    merchant: null,
    date: null,
    items: [],
    subtotal: null,
    tax: null,
    total: null,
    payment_method: null,
  },
  form: { form_title: null, fields: {}, submission_date: null, submitted_by: null },
  report: {
    title: null,
    author: null,
    date: null,
    summary: null,
    key_findings: [],
    recommendations: [],
  },
  letter: { sender: null, recipient: null, date: null, subject: null, body_summary: null },
  resume: {
    name: null,
    email: null,
    phone: null,
    location: null,
    summary: null,
    skills: [],
    experience: [],
    education: [],
    certifications: [],
    languages: [],
  },
  unknown: { raw_content: null, detected_fields: {} },
}

const REQUIRED = {
  invoice: ['vendor', 'invoice_number', 'total_amount'],
  contract: ['parties', 'effective_date'],
  receipt: ['merchant', 'total'],
  form: ['form_title'],
  report: ['title', 'key_findings'],
  letter: ['sender', 'recipient'],
  resume: ['name'],
  unknown: [],
}

function value(text, expression) {
  return text.match(expression)?.[1]?.trim() || null
}

function section(text, heading, stops = []) {
  const lines = []
  let active = false
  for (const line of linesOf(text)) {
    const [label, ...rest] = line.split(':')
    const name = label.toLowerCase().trim()
    if (active) {
      if (stops.includes(name)) break
      lines.push(line)
    } else if (name === heading) {
      active = true
      lines.push(rest.join(':'))
    }
  }
  return lines.join('\n').trim() || null
}

function linesOf(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function classify(text) {
  const lowered = text.toLowerCase()
  const ranked = Object.entries(TYPES).map(([type, signals]) => [
    type,
    signals.filter((signal) => lowered.includes(signal)).length,
  ])
  if (/[\w.+-]{1,64}@[\w.-]{1,255}\.\w+/.test(text) && lowered.includes('experience')) {
    ranked.find(([type]) => type === 'resume')[1] += 2
  }
  ranked.sort((a, b) => b[1] - a[1])
  let [docType, count] = ranked[0]
  if (count < 2 || ranked[1][1] === count) docType = 'unknown'
  return {
    doc_type: docType,
    confidence: docType === 'unknown' ? 0.35 : Math.min(0.96, 0.64 + count * 0.07),
    reasoning:
      docType === 'unknown'
        ? 'No document type had enough matching structural signals.'
        : `Matched ${count} structural signals associated with ${docType} documents.`,
  }
}

function extract(text, type) {
  const data = structuredClone(SCHEMAS[type])
  const lines = linesOf(text)
  if (type === 'invoice')
    Object.assign(data, {
      vendor: value(text, /^[ \t]*(?:vendor|from)[ \t]*:[ \t]*(.+)$/im),
      invoice_number: value(
        text,
        /^[ \t]*invoice[ \t]*(?:number\b|no\b\.?|#)[ \t]*:?[ \t]*([^: \t\n][^\n]*)$/im
      ),
      date: value(text, /^[ \t]*invoice[ \t]*date[ \t]*:[ \t]*(.+)$/im),
      due_date: value(text, /^[ \t]*due[ \t]*date[ \t]*:[ \t]*(.+)$/im),
      total_amount: value(
        text,
        /^[ \t]*(?:total[ \t]*due|total[ \t]*amount|amount[ \t]*due|grand[ \t]*total|total)[ \t]*:[ \t]*(.+)$/im
      ),
      tax: value(text, /^[ \t]*tax(?:[ \t]*\([^)]*\))?[ \t]*:[ \t]*(.+)$/im),
      payment_terms: value(text, /^[ \t]*payment[ \t]*terms[ \t]*:[ \t]*(.+)$/im),
      line_items: lineItems(lines),
    })
  else if (type === 'receipt')
    Object.assign(data, {
      merchant:
        value(text, /^[ \t]*merchant[ \t]*:[ \t]*(.+)$/im) ||
        (/^receipt$/i.test(lines[0]) ? null : lines[0]),
      date: value(text, /^[ \t]*date[ \t]*:[ \t]*(.+)$/im),
      subtotal: value(text, /^[ \t]*subtotal[ \t]*:[ \t]*(.+)$/im),
      tax: value(text, /^[ \t]*tax[ \t]*:[ \t]*(.+)$/im),
      total: value(text, /^[ \t]*total[ \t]*:[ \t]*(.+)$/im),
      payment_method: value(text, /^[ \t]*payment[ \t]*:[ \t]*(.+)$/im),
      items: lineItems(lines),
    })
  else if (type === 'contract')
    Object.assign(data, {
      parties: [
        value(text, /^[ \t]*party[ \t]*a[ \t]*:[ \t]*(.+)$/im),
        value(text, /^[ \t]*party[ \t]*b[ \t]*:[ \t]*(.+)$/im),
      ].filter(Boolean),
      effective_date: value(text, /^[ \t]*effective[ \t]*date[ \t]*:[ \t]*(.+)$/im),
      expiration_date: value(text, /^[ \t]*expiration[ \t]*date[ \t]*:[ \t]*(.+)$/im),
      governing_law: value(text, /^[ \t]*governing[ \t]*law[ \t]*:[ \t]*(.+)$/im),
      termination_clause: value(text, /^[ \t]*termination[ \t]*:[ \t]*(.+)$/im),
      key_obligations: lines
        .filter((line) => /\b(shall|agrees? to|must)\b/i.test(line))
        .slice(0, 8),
    })
  else if (type === 'resume')
    Object.assign(data, {
      name: lines[0] || null,
      email: value(text, /\b([\w.+-]{1,64}@[\w.-]{1,255}\.\w+)\b/i),
      phone: value(text, /((?:\+?\d[\d\s().-]{7,}\d))\b/),
      location: lines.slice(0, 5).find((line) => /,[ \t]*[A-Z]{2}\b/.test(line)) || null,
      summary: section(text, 'summary', ['skills', 'experience', 'education']),
      skills: (section(text, 'skills', ['experience', 'education', 'certifications']) || '')
        .split(/[,|•\n]/)
        .map((item) => item.trim())
        .filter(Boolean),
      experience: section(text, 'experience', ['education', 'certifications'])
        ? [{ text: section(text, 'experience', ['education', 'certifications']) }]
        : [],
      education: section(text, 'education', ['certifications'])
        ? [{ text: section(text, 'education', ['certifications']) }]
        : [],
    })
  else if (type === 'report')
    Object.assign(data, {
      title: value(text, /^[ \t]*title[ \t]*:[ \t]*(.+)$/im) || lines[0],
      author: value(text, /^[ \t]*author[ \t]*:[ \t]*(.+)$/im),
      date: value(text, /^[ \t]*date[ \t]*:[ \t]*(.+)$/im),
      summary: section(text, 'executive summary', ['key findings', 'recommendations']),
      key_findings: bullets(section(text, 'key findings', ['recommendations'])),
      recommendations: bullets(section(text, 'recommendations')),
    })
  else if (type === 'letter')
    Object.assign(data, {
      sender: value(text, /^[ \t]*from[ \t]*:[ \t]*(.+)$/im),
      recipient:
        value(text, /^[ \t]*to[ \t]*:[ \t]*(.+)$/im) || value(text, /^[ \t]*dear\s+([^,]+)/im),
      date: value(text, /^[ \t]*date[ \t]*:[ \t]*(.+)$/im),
      subject: value(text, /^[ \t]*subject[ \t]*:[ \t]*(.+)$/im),
      body_summary:
        lines
          .filter((line) => line.split(/\s+/).length >= 6)
          .slice(0, 2)
          .join(' ') || null,
    })
  else if (type === 'form') {
    Object.assign(data, {
      form_title: value(text, /^[ \t]*form[ \t]*title[ \t]*:[ \t]*(.+)$/im) || lines[0],
      submission_date: value(text, /^[ \t]*submission[ \t]*date[ \t]*:[ \t]*(.+)$/im),
      submitted_by: value(text, /^[ \t]*submitted[ \t]*by[ \t]*:[ \t]*(.+)$/im),
    })
    for (const line of lines) {
      const [key, ...rest] = line.split(':')
      if (rest.length && !/^(form title|submission date|submitted by)$/i.test(key))
        data.fields[key.trim()] = rest.join(':').trim()
    }
  } else data.raw_content = text.slice(0, 4000)
  return data
}

function lineItems(lines) {
  return lines
    .flatMap((line) => {
      const match = line.match(/(\$\s*[\d,]+(?:\.\d{2})?)\s*$/)
      if (!match || /^(subtotal|total|tax|payment|grand total|amount due)/i.test(line)) return []
      return [
        {
          description: line
            .slice(0, match.index)
            .replace(/^[-•\d.\s]+/, '')
            .trim(),
          amount: match[1].replace(/\s/g, ''),
        },
      ]
    })
    .filter((item) => item.description)
    .slice(0, 50)
}

function bullets(text) {
  return text
    ? text
        .split(/\n/)
        .map((item) => item.replace(/^[-•]\s*/, '').trim())
        .filter(Boolean)
    : []
}

function readStructured(source, ext) {
  let pairs
  if (ext === 'json') {
    let data
    try {
      data = JSON.parse(source)
    } catch {
      throw new Error('Invalid JSON document.')
    }
    if (!data || Array.isArray(data) || typeof data !== 'object')
      throw new Error('Upload one JSON object per document.')
    pairs = Object.entries(data)
  } else if (ext === 'csv') {
    // Quoting and embedded newlines need the full CSV reader on the API.
    if (source.includes('"')) throw new Error('Reconnect the API to read quoted CSV files.')
    const [header, ...rows] = linesOf(source).map((line) =>
      line.split(',').map((cell) => cell.trim())
    )
    if (!rows.length || rows.some((row) => row.length !== header.length))
      throw new Error('Invalid CSV table.')
    if (header.join(',').toLowerCase() === 'field,value') pairs = rows
    else if (rows.length === 1) pairs = header.map((key, i) => [key, rows[0][i]])
    else throw new Error('Upload one CSV record or a field,value table.')
  } else if (ext === 'md') return source.replace(/^#{1,6}[ \t]+/gm, '').replaceAll('**', '')
  else return source

  const seen = new Set()
  return pairs
    .map(([key, value]) => {
      const label = key.trim().replaceAll('_', ' ').toLowerCase()
      if (!label || seen.has(label)) throw new Error('Field names must be unique and non-empty.')
      seen.add(label)
      return value == null
        ? ''
        : `${label}: ${typeof value === 'object' ? JSON.stringify(value) : value}`
    })
    .join('\n')
}

export function processInBrowser(source, ext) {
  const started = performance.now()
  if (source.includes('\0') || source.length > 200000)
    throw new Error('Use readable text up to 200,000 characters.')
  const text = readStructured(source.replace(/\r\n?/g, '\n'), ext)
  if (text.trim().length < 10) throw new Error('Provide at least 10 readable characters.')
  const classification = classify(text)
  const type = classification.doc_type
  const extracted = extract(text, type)
  const missing = REQUIRED[type].filter((key) => {
    const item = extracted[key]
    return item == null || item === '' || (Array.isArray(item) && !item.length)
  })
  const issues = missing.map((key) => `Required field is missing: ${key.replaceAll('_', ' ')}`)
  if (type === 'contract' && new Set(extracted.parties.map((p) => p.toLowerCase())).size < 2)
    issues.push('Two distinct parties are required')
  if (type === 'resume' && !extracted.email && !extracted.phone)
    issues.push('Missing contact information')
  if (type === 'form' && !Object.keys(extracted.fields).length)
    issues.push('No form fields detected')
  const reason =
    type === 'unknown'
      ? 'Document type could not be identified.'
      : 'Browser preview only. Verify fields against the original or reconnect the API.'
  const job = Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
  return {
    job_id: job,
    status: 'complete',
    llm_provider: 'Browser only',
    pipeline: {
      agent1_classification: classification,
      agent2_extraction: extracted,
      agent3_validation: {
        valid: false,
        confidence: 0.35,
        issues,
        warnings: [reason],
        human_review_required: true,
        review_reason: issues[0] || reason,
      },
    },
    processing_time_ms: Math.max(1, Math.round(performance.now() - started)),
  }
}
