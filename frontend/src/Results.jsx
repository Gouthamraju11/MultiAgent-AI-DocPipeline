import { useState } from 'react'
import { Icon } from './Icon.jsx'

function label(key) {
  const name = key.replaceAll('_', ' ')
  return name.charAt(0).toUpperCase() + name.slice(1)
}

function FieldValue({ value, depth = 0 }) {
  if (value == null || value === '' || (typeof value === 'object' && !Object.keys(value).length))
    return <span className="muted">Not detected</span>
  if (typeof value !== 'object') return String(value)
  if (depth > 2) return JSON.stringify(value)
  if (Array.isArray(value))
    return (
      <ul>
        {value.map((item, index) => (
          <li key={index}>
            <FieldValue value={item} depth={depth + 1} />
          </li>
        ))}
      </ul>
    )
  return Object.entries(value).map(([key, item]) => (
    <div key={key}>
      <span className="muted">{label(key)} </span>
      <FieldValue value={item} depth={depth + 1} />
    </div>
  ))
}

export function download(result, filename) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' })
  )
  const link = document.createElement('a')
  link.href = url
  link.download = filename || `docpipeline-${result.job_id}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function Results({ result, filename }) {
  const [raw, setRaw] = useState(false)
  const {
    agent1_classification: type,
    agent2_extraction: fields,
    agent3_validation: quality,
  } = result.pipeline
  const review =
    !quality.valid ||
    quality.human_review_required ||
    type.doc_type === 'unknown' ||
    quality.issues.length > 0
  const notes = [
    ...new Set(
      [...quality.issues, ...(review ? [quality.review_reason] : []), ...quality.warnings].filter(
        Boolean
      )
    ),
  ]
  return (
    <section className="panel output" aria-label="Pipeline results">
      <div className="panel-heading">
        <h2>Results</h2>
        <button className="button" onClick={() => download(result)}>
          <Icon name="download" />
          Export JSON
        </button>
      </div>
      {filename && (
        <p className="result-source">
          <Icon name="file" />
          {filename}
        </p>
      )}
      <div className={review ? 'verdict review' : 'verdict'} role="status">
        <Icon name={review ? 'warning' : 'check'} />
        <div>
          <strong>{review ? 'Human review required' : 'Validation passed'}</strong>
          {notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>
      </div>
      <details className="classification">
        <summary>
          {label(type.doc_type)} · {Math.round(type.confidence * 100)}% classification confidence
        </summary>
        <p>{type.reasoning}</p>
      </details>
      <div className="view-switch">
        <button aria-pressed={!raw} onClick={() => setRaw(false)}>
          Extracted fields
        </button>
        <button aria-pressed={raw} onClick={() => setRaw(true)}>
          JSON
        </button>
      </div>
      {raw ? (
        <pre tabIndex={0}>{JSON.stringify(result, null, 2)}</pre>
      ) : (
        <dl>
          {Object.entries(fields).map(([key, value]) => (
            <div className="row" key={key}>
              <dt>{label(key)}</dt>
              <dd>
                <FieldValue value={value} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="meta">
        <span>Job {result.job_id}</span>
        <span>{result.processing_time_ms} ms</span>
      </div>
    </section>
  )
}
