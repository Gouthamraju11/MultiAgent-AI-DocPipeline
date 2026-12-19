import { useEffect, useRef, useState } from 'react'
import { LOCAL, MAX_CHARS, extensions, getHealth, processDocument } from './client.js'
import { EXAMPLES } from './examples.js'
import { Icon } from './Icon.jsx'
import { Results } from './Results.jsx'
import { MAX_FILES, CONCURRENCY, prepare, processBatch } from './batch.js'
import { Queue } from './Queue.jsx'
import './App.css'

const stages = [
  ['classify', 'Classify', 'Identify the document type and report confidence.'],
  ['extract', 'Extract', 'Organize the document into type-specific fields.'],
  ['validate', 'Validate', 'Check required values and flag issues for review.'],
]

function Progress({ busy, error, ready }) {
  return (
    <section className="panel progress" aria-label="Pipeline stages">
      <div className="panel-heading">
        <h2>Processing pipeline</h2>
        <span className="status" role="status">
          {busy ? 'Processing…' : error ? 'No result' : ready ? 'Ready to run' : 'Awaiting input'}
        </span>
      </div>
      <ol>
        {stages.map(([icon, name, detail]) => (
          <li key={name}>
            <span className="stage-icon">
              <Icon name={icon} size={21} />
            </span>
            <div>
              <h3>{name}</h3>
              <p>{detail}</p>
            </div>
          </li>
        ))}
      </ol>
      <div className="output-note">
        <Icon name="source" /> Output<span>Structured fields and JSON</span>
      </div>
    </section>
  )
}

function App() {
  const [mode, setMode] = useState('upload')
  const [items, setItems] = useState([])
  const [selected, setSelected] = useState(null)
  const nextId = useRef(0)
  const textFile = useRef(null)
  const [text, setText] = useState('')
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [textResult, setTextResult] = useState(null)
  const [error, setError] = useState('')
  const [health, setHealth] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const picker = useRef(null)
  const output = useRef(null)
  const editing = mode === 'text'
  const current = items.find((item) => item.id === selected) || items[0]
  const result = editing ? textResult : current?.result
  const pending = items.filter((item) => item.status === 'Ready')
  const failed = items.filter((item) => item.status === 'Failed')
  const ready =
    health &&
    (editing
      ? text.trim().length >= 10 && text.length <= MAX_CHARS
      : pending.length + failed.length > 0)
  const formats = extensions(health)
  const reviewCount = items.filter((row) => row.status === 'Review').length
  const passedCount = items.filter((row) => row.status === 'Passed').length
  const problemCount = items.filter((row) => row.error).length

  useEffect(() => {
    let current = true
    getHealth()
      .catch(() => LOCAL)
      .then((data) => {
        if (current) {
          setHealth(data)
          setItems((rows) =>
            rows.map((row) => (row.result ? row : prepare(row.id, row.file, data)))
          )
        }
      })
    return () => {
      current = false
    }
  }, [attempt])

  useEffect(() => {
    if (
      result &&
      (editing || items.length === 1) &&
      window.matchMedia('(max-width: 820px)').matches
    )
      output.current.scrollIntoView()
  }, [result])

  function clearOutput() {
    setTextResult(null)
    setError('')
  }

  function reset() {
    clearOutput()
    textFile.current = null
    setItems([])
    setSelected(null)
    setText('')
    setMode('upload')
  }

  function selectFiles(files) {
    if (!health || busy || !files.length) return
    if (items.length + files.length > MAX_FILES) {
      setError(`Choose up to ${MAX_FILES} files in total. No files were added.`)
      return
    }
    setError('')
    const rows = Array.from(files, (file) => prepare(++nextId.current, file, health))
    setItems([...items, ...rows])
    setSelected((rows.find((row) => !row.error) || rows[0]).id)
  }

  function remove(id) {
    setItems(items.filter((item) => item.id !== id))
    setError('')
  }

  async function run(onlyId) {
    if (busy || !ready) return
    setBusy(true)
    clearOutput()
    try {
      if (editing) {
        if (health.mode === 'queued' && textFile.current?.text !== text)
          textFile.current = {
            text,
            file: new File([text], 'document.txt', { type: 'text/plain' }),
          }
        setTextResult(
          await processDocument(
            health,
            health.mode === 'queued' ? textFile.current.file : null,
            text
          )
        )
        return
      }
      const work = onlyId
        ? failed.filter((row) => row.id === onlyId)
        : pending.length
        ? pending
        : failed
      const ids = new Set(work.map((row) => row.id))
      setSelected(work[0].id)
      setItems((rows) =>
        rows.map((row) => (ids.has(row.id) ? { ...row, status: 'Queued', error: '' } : row))
      )
      await processBatch(work, health, (id, patch) => {
        setItems((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row)))
      })
    } catch (failure) {
      setError(failure.message || 'Could not process this document.')
    } finally {
      setBusy(false)
    }
  }

  function actionLabel() {
    if (busy) return 'Processing…'
    if (editing || pending.length === 1 || !items.length) return 'Process document'
    if (pending.length) return `Process ${pending.length} documents`
    if (failed.length) return `Retry failed (${failed.length})`
    return 'No pending files'
  }

  return (
    <>
      <header>
        <div className="container bar">
          <div className="brand">
            <svg width="30" height="32" viewBox="0 0 30 32" aria-hidden="true">
              <path fill="#3935af" d="M1 9h14l8 8v14H1z" />
              <path fill="#6864ee" d="M7 1h14l8 8v15H7z" />
              <path fill="#cccaff" d="M21 1v8h8z" />
              <path stroke="white" strokeWidth="2" d="M12 13h12m-12 5h8" />
            </svg>
            DocPipeline
          </div>
          <div className="connection">
            <span className={health?.browser ? 'dot offline' : health ? 'dot' : ''} />
            {health?.mode === 'demo'
              ? 'API connected · Rules'
              : health?.llm_provider ?? 'Checking API…'}
            {(health?.browser || error || failed.length > 0) && (
              <button
                disabled={busy || !health}
                onClick={() => {
                  clearOutput()
                  setHealth(null)
                  setAttempt((n) => n + 1)
                }}
              >
                <Icon name="reset" />
                Reconnect
              </button>
            )}
          </div>
        </div>
      </header>
      <main className="container">
        <div className="title">
          <div>
            <h1>Document workspace</h1>
            <p>Upload a batch, inspect each result and export structured data.</p>
          </div>
          <button
            className="button"
            disabled={busy || (!items.length && !text && !error)}
            onClick={reset}
          >
            <Icon name="new" />
            {items.length > 1 ? 'New batch' : 'New document'}
          </button>
        </div>
        {!editing && items.length > 1 && (
          <section className="overview" aria-label="Batch summary">
            {[
              [items.length, 'Documents', 'file'],
              [passedCount, 'Passed', 'check'],
              [reviewCount, 'Need review', 'validate'],
              [problemCount, 'Errors', 'warning'],
            ].map(([count, label, icon]) => (
              <div key={label}>
                <Icon name={icon} size={19} />
                <strong>{count}</strong>
                <span>{label}</span>
              </div>
            ))}
          </section>
        )}
        <div className="workspace">
          <section className="panel input" aria-label="Source document">
            <div className="panel-heading">
              <h2>Source documents</h2>
              <select
                aria-label="Load sample"
                value=""
                disabled={busy}
                onChange={(event) => {
                  clearOutput()
                  if (event.target.value === 'batch') {
                    setMode('upload')
                    selectFiles(
                      Object.entries(EXAMPLES).map(
                        ([type, value]) => new File([value], type + '.txt', { type: 'text/plain' })
                      )
                    )
                    return
                  }
                  setText(EXAMPLES[event.target.value])
                  setMode('text')
                }}
              >
                <option disabled value="">
                  Load sample
                </option>
                <option value="batch" disabled={!health}>
                  Mixed batch (7 files)
                </option>
                {Object.keys(EXAMPLES).map((type) => (
                  <option key={type} value={type}>
                    {type[0].toUpperCase() + type.slice(1)}
                  </option>
                ))}
              </select>
            </div>
            <div className="switch">
              {['upload', 'text'].map((key) => (
                <button
                  key={key}
                  aria-pressed={mode === key}
                  disabled={busy}
                  onClick={() => {
                    if (mode !== key) {
                      setMode(key)
                      clearOutput()
                    }
                  }}
                >
                  <Icon name={key === 'upload' ? 'upload' : 'type'} />
                  {key === 'upload' ? 'Upload files' : 'Paste text'}
                </button>
              ))}
            </div>
            {editing ? (
              <>
                <textarea
                  aria-label="Document text"
                  spellCheck={false}
                  disabled={busy}
                  value={text}
                  placeholder="Paste your document here or load a sample above."
                  onChange={(event) => {
                    clearOutput()
                    setText(event.target.value)
                  }}
                />
                <div className="counter">
                  <span>
                    {text.trim().length < 10
                      ? 'Minimum 10 characters'
                      : text.length > MAX_CHARS
                      ? 'Text is too long'
                      : ''}
                  </span>
                  {text.length.toLocaleString()} / 200,000
                </div>
              </>
            ) : (
              <div
                className={['drop', dragging && 'active', items.length && 'compact']
                  .filter(Boolean)
                  .join(' ')}
                onDragOver={(event) => {
                  event.preventDefault()
                  if (!busy) setDragging(true)
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false)
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  setDragging(false)
                  selectFiles(event.dataTransfer.files)
                }}
              >
                <input
                  hidden
                  disabled={busy || !health}
                  ref={picker}
                  type="file"
                  multiple
                  aria-label="Choose document"
                  accept={formats.map((ext) => '.' + ext).join(',')}
                  onChange={(event) => {
                    selectFiles(event.target.files)
                    event.target.value = ''
                  }}
                />
                <span className="upload-icon">
                  <Icon name="upload" size={24} />
                </span>
                <strong>Drop files here</strong>
                <span>{formats.join(' · ').toUpperCase()}</span>
                <span>
                  Up to {MAX_FILES} files · {health?.max_upload_mb || 10} MB each
                </span>
                <button
                  className="button"
                  disabled={busy || !health || items.length >= MAX_FILES}
                  onClick={() => picker.current.click()}
                >
                  {items.length ? 'Add files' : 'Browse files'}
                </button>
              </div>
            )}
            {!editing && items.length > 0 && (
              <Queue
                items={items}
                selected={current.id}
                select={setSelected}
                busy={busy || !health}
                remove={remove}
                retry={run}
              />
            )}
            {error && (
              <div role="alert">
                <Icon name="warning" />
                {error}
              </div>
            )}
            <button className="run" disabled={!ready || busy} onClick={() => run()}>
              {actionLabel()}
              <Icon name="arrow" />
            </button>
            {!editing && (
              <p className="parallel">Up to {CONCURRENCY} files at a time · Independent results</p>
            )}
            <p className="privacy">
              {health?.browser
                ? 'API unavailable. Files stay in this browser. Results need manual verification.'
                : health?.mode === 'queued'
                ? 'Files go to the configured cloud workspace for processing.'
                : health?.mode === 'demo'
                ? 'The API processes documents with rules. No external model is used.'
                : health
                ? `Document text will be sent to ${health.llm_provider}.`
                : 'Checking processing mode…'}
            </p>
          </section>
          <div ref={output} className="output-wrap">
            {result ? (
              <Results
                key={result.job_id}
                result={result}
                filename={!editing && current?.file.name}
              />
            ) : (
              <>
                {!editing && current && (
                  <div className="focus-file">
                    <Icon name="file" />
                    {current.file.name}
                    <span>{current.stage || current.status}</span>
                  </div>
                )}
                <Progress
                  busy={editing ? busy : current?.status === 'Processing'}
                  error={error || (!editing && current?.error)}
                  ready={ready}
                />
              </>
            )}
          </div>
        </div>
        <footer>
          <span>Use selectable text for PDFs. Scans require OCR.</span>
          <a
            href="https://github.com/Gouthamraju11/MultiAgent-AI-DocPipeline"
            target="_blank"
            rel="noreferrer"
          >
            <Icon name="source" />
            Source code
          </a>
        </footer>
      </main>
    </>
  )
}

export default App
