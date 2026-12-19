import { Icon } from './Icon.jsx'
import { download } from './Results.jsx'

export function Queue({ items, selected, select, remove, busy, retry }) {
  const done = items.filter((item) => item.result).length
  const failed = items.filter((item) => item.error).length
  const active = items.filter((item) => item.status === 'Processing').length
  function exportBatch() {
    download(
      items.map(({ file, result, status, error }, index) => ({
        position: index + 1,
        filename: file.name,
        status,
        result,
        error: error || undefined,
      })),
      'docpipeline-batch.json'
    )
  }
  return (
    <section className="queue" aria-label="Document queue">
      <div className="queue-heading">
        <h3>
          {items.length} {items.length === 1 ? 'document' : 'documents'}
        </h3>
        {done > 0 && items.length > 1 && (
          <button disabled={busy} onClick={exportBatch}>
            <Icon name="download" size={15} /> Export batch
          </button>
        )}
      </div>
      <div className="queue-stats" role="status">
        {done} processed · {active} processing · {failed} {failed === 1 ? 'error' : 'errors'}
      </div>
      <progress aria-label="Documents finished" value={done + failed} max={items.length} />
      <ol>
        {items.map(({ id, file, status, stage, error, result }, index) => (
          <li key={id} className={selected === id ? 'selected' : ''}>
            <button className="document" aria-pressed={selected === id} onClick={() => select(id)}>
              <span className="filetype">
                {file.name.split('.').pop().slice(0, 5).toUpperCase()}
              </span>
              <span className="file-info">
                <strong title={file.name}>{file.name}</strong>
                <small>
                  #{index + 1} · {(file.size / 1024).toFixed(1)} KB
                  {stage && ' · ' + stage}
                  {result && ' · ' + result.pipeline.agent1_classification.doc_type}
                </small>
              </span>
              <span className={'badge ' + status}>{status}</span>
            </button>
            {status === 'Failed' && (
              <button aria-label={'Retry ' + file.name} disabled={busy} onClick={() => retry(id)}>
                <Icon name="reset" />
              </button>
            )}
            <button
              title={'Remove ' + file.name}
              aria-label={items.length === 1 ? 'Remove file' : 'Remove file ' + (index + 1)}
              disabled={busy}
              onClick={() => remove(id)}
            >
              <Icon name="clear" />
            </button>
            {error && <p role="alert">{error}</p>}
          </li>
        ))}
      </ol>
    </section>
  )
}
