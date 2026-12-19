import { useEffect, useRef, useState } from 'react'
import { LOCAL, MAX_CHARS, checkFile, extensions, getHealth, processDocument } from './client.js'
import { EXAMPLES } from './examples.js'
import { Icon } from './Icon.jsx'
import { Results } from './Results.jsx'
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
  const [file, setFile] = useState(null)
  const [text, setText] = useState('')
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [health, setHealth] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const picker = useRef(null)
  const output = useRef(null)
  const editing = mode === 'text'
  const fileProblem = file && health && !editing ? checkFile(file, health) : ''
  const ready =
    health &&
    (editing ? text.trim().length >= 10 && text.length <= MAX_CHARS : !!file && !fileProblem)
  const formats = extensions(health)

  useEffect(() => {
    let current = true
    getHealth()
      .catch(() => LOCAL)
      .then((data) => {
        if (current) setHealth(data)
      })
    return () => {
      current = false
    }
  }, [attempt])

  useEffect(() => {
    if (result && window.matchMedia('(max-width: 820px)').matches) output.current.scrollIntoView()
  }, [result])

  function clearOutput() {
    setResult(null)
    setError('')
  }

  function reset() {
    clearOutput()
    setFile(null)
    setText('')
    setMode('upload')
  }

  function selectFiles(files) {
    if (busy || !files.length) return
    clearOutput()
    const problem =
      files.length !== 1 ? 'Select one document at a time.' : checkFile(files[0], health)
    setFile(problem ? null : files[0])
    setError(problem)
  }

  async function run() {
    if (!ready || busy) return
    setBusy(true)
    clearOutput()
    try {
      setResult(await processDocument(health, editing ? null : file, text))
    } catch (failure) {
      setError(failure.message || 'Could not process this document.')
    } finally {
      setBusy(false)
    }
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
            {(health?.browser || error) && (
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
            <p>Process one document, review the extracted fields and export the result.</p>
          </div>
          <button className="button" disabled={busy || (!file && !text && !error)} onClick={reset}>
            <Icon name="new" />
            New document
          </button>
        </div>
        <div className="workspace">
          <section className="panel input" aria-label="Source document">
            <div className="panel-heading">
              <h2>Source document</h2>
              <select
                aria-label="Load sample"
                value=""
                disabled={busy}
                onChange={(event) => {
                  clearOutput()
                  setText(EXAMPLES[event.target.value])
                  setMode('text')
                }}
              >
                <option disabled value="">
                  Load sample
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
                  {key === 'upload' ? 'Upload file' : 'Paste text'}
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
                className={dragging ? 'drop active' : 'drop'}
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
                  disabled={busy}
                  ref={picker}
                  type="file"
                  aria-label="Choose document"
                  accept={formats.map((ext) => '.' + ext).join(',')}
                  onChange={(event) => {
                    selectFiles(event.target.files)
                    event.target.value = ''
                  }}
                />
                {file ? (
                  <>
                    <Icon name="file" size={34} />
                    <strong>{file.name}</strong>
                    <span>{(file.size / 1024).toFixed(1)} KB</span>
                    <button
                      className="button"
                      disabled={busy}
                      onClick={() => {
                        clearOutput()
                        setFile(null)
                      }}
                    >
                      <Icon name="clear" />
                      Remove file
                    </button>
                  </>
                ) : (
                  <>
                    <span className="upload-icon">
                      <Icon name="upload" size={24} />
                    </span>
                    <strong>Drop a file here</strong>
                    <span>
                      {formats.join(', ').toUpperCase()} · Up to {health?.max_upload_mb || 10} MB
                    </span>
                    <button
                      className="button"
                      disabled={busy}
                      onClick={() => picker.current.click()}
                    >
                      Browse files
                    </button>
                  </>
                )}
              </div>
            )}
            {(error || fileProblem) && (
              <div role="alert">
                <Icon name="warning" />
                {error || fileProblem}
              </div>
            )}
            <button className="run" disabled={!ready || busy} onClick={run}>
              {busy ? (
                'Processing document…'
              ) : (
                <>
                  Process document <Icon name="arrow" />
                </>
              )}
            </button>
            <p className="privacy">
              {health?.browser
                ? 'API unavailable. Files stay in this browser. Results need manual verification.'
                : health?.mode === 'demo'
                ? 'The API processes documents with rules. No external model is used.'
                : health
                ? `Document text will be sent to ${health.llm_provider}.`
                : 'Checking processing mode…'}
            </p>
          </section>
          <div ref={output} className="output-wrap">
            {result ? (
              <Results result={result} />
            ) : (
              <Progress busy={busy} error={error || fileProblem} ready={ready} />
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
