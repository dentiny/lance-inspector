import { useEffect, useState } from 'react'
import {
  ArrowRight,
  CircleAlert,
  Database,
  FolderOpen,
  GitBranch,
  HardDrive,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react'
import { connectReference, errorMessage, resolveDatasets } from '../api'
import type {
  ConnectedDataset,
  ReferenceCatalog,
  ResolveResponse,
  ResolvedDatasetEntry,
  WorkspaceTableRef,
} from '../types'
import { LineageGraph } from './LineageGraph'

const SQL_ALIAS_RE = /^[a-z_][a-z0-9_]{0,62}$/

function useEscapeKey(onEscape?: () => void) {
  useEffect(() => {
    if (!onEscape) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onEscape()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onEscape])
}

export type PackSelectionItem = {
  entry: ResolvedDatasetEntry
  name: string
  reference: string
}

export function DatasetConnector({
  mode = 'open',
  currentUri,
  onDiscovered,
  onResolvedPack,
  onCancel,
}: {
  mode?: 'open' | 'add'
  currentUri?: string
  onDiscovered: (catalog: ReferenceCatalog) => void
  onResolvedPack?: (response: ResolveResponse) => void
  onCancel?: () => void
}) {
  useEscapeKey(onCancel)
  const [uris, setUris] = useState<string[]>([
    mode === 'add' ? '' : (currentUri ?? ''),
  ])
  const [error, setError] = useState('')
  const [discovering, setDiscovering] = useState(false)

  const trimmedUris = uris.map((item) => item.trim()).filter(Boolean)

  const updateUri = (index: number, value: string) => {
    const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    if (lines.length > 1) {
      setUris((current) => [
        ...current.slice(0, index),
        ...lines,
        ...current.slice(index + 1),
      ])
      return
    }
    setUris((current) => current.map((item, idx) => (idx === index ? value : item)))
  }

  const addUriRow = () => {
    setUris((current) => [...current, ''])
  }

  const removeUriRow = (index: number) => {
    setUris((current) => (current.length <= 1 ? [''] : current.filter((_, idx) => idx !== index)))
  }

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (trimmedUris.length === 0) return
    setDiscovering(true)
    setError('')
    resolveDatasets(trimmedUris)
      .then((result) => {
        if (
          mode !== 'add'
          && result.datasets.length === 1
          && result.expanded_folders.length === 0
        ) {
          onDiscovered(result.datasets[0].catalog)
        } else if (onResolvedPack) {
          onResolvedPack(result)
        } else if (result.datasets[0]) {
          onDiscovered(result.datasets[0].catalog)
        }
      })
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setDiscovering(false))
  }

  const isAddMode = mode === 'add'

  return (
    <div className={onCancel ? 'connector-overlay' : 'connector-screen'}>
      <section className="connector-card">
        <div className="connector-brand"><span className="brand-mark"><Database /></span><strong>Lance Inspector</strong></div>
        <span className="eyebrow">{isAddMode ? 'Add to workspace' : 'Open dataset or pack'}</span>
        <h1>{isAddMode ? 'Add Lance datasets' : 'Inspect Lance storage'}</h1>
        <p>Enter a Lance dataset, a folder containing multiple datasets (.lance suffix optional), or add multiple locations.</p>
        <form onSubmit={submit}>
          <div className="connector-uri-list">
            {uris.map((entry, index) => (
              <div className="connector-fields" key={index}>
                <div className="connector-control">
                  {index === 0 && (
                    <label htmlFor="dataset-location">
                      {uris.length > 1 ? 'Dataset or folder locations' : 'Dataset or folder location'}
                    </label>
                  )}
                  <div className="connector-input">
                    <HardDrive size={17} />
                    <input
                      id={index === 0 ? 'dataset-location' : `dataset-location-${index}`}
                      aria-label={index === 0 ? 'Dataset location' : `Additional dataset location ${index + 1}`}
                      value={entry}
                      onChange={(event) => updateUri(index, event.target.value)}
                      placeholder="/data/pack_or_dataset or s3://bucket/path"
                      autoFocus={index === uris.length - 1}
                      spellCheck={false}
                    />
                    {uris.length > 1 && (
                      <button
                        type="button"
                        className="connector-row-remove"
                        aria-label={`Remove location ${index + 1}`}
                        onClick={() => removeUriRow(index)}
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>
                </div>
                {index === 0 ? (
                  <button className="connector-submit" type="submit" disabled={discovering || trimmedUris.length === 0}>
                    {discovering ? <RefreshCw className="spin" size={16} /> : <ArrowRight size={16} />}
                    {discovering ? 'Reading' : 'Continue'}
                  </button>
                ) : <span />}
              </div>
            ))}
          </div>
          <div className="connector-multi-bar">
            <button
              type="button"
              className="connector-add-uri"
              onClick={addUriRow}
              disabled={discovering}
            >
              <Plus size={13} />
              Add another dataset or folder
            </button>
            <span className="connector-multi-hint">Tip: paste multiple lines or point at a folder containing Lance datasets</span>
          </div>
        </form>
        {error && <div className="connector-error"><CircleAlert size={15} />{error}</div>}
        <div className="connector-hints">
          <span><strong>Single or Pack</strong> open one dataset, a pack folder, or several datasets together</span>
          <span><strong>Cloud</strong> S3 with server credentials</span>
          <span><strong>SQL &amp; Relations</strong> all opened datasets become queryable together</span>
        </div>
        {onCancel && <button className="connector-cancel" onClick={onCancel}>Cancel</button>}
      </section>
    </div>
  )
}

function uniqueAlias(base: string, taken: Set<string>) {
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  let suffix = 2
  while (true) {
    const candidate = `${base.slice(0, 63 - String(suffix).length - 1)}_${suffix}`
    if (!taken.has(candidate)) {
      taken.add(candidate)
      return candidate
    }
    suffix += 1
  }
}

export function PackReview({
  mode = 'open',
  response,
  existingNames = [],
  overlay,
  connecting,
  error,
  onConfirm,
  onBack,
}: {
  mode?: 'open' | 'add'
  response: ResolveResponse
  existingNames?: string[]
  overlay?: boolean
  connecting?: boolean
  error?: string
  onConfirm: (items: PackSelectionItem[]) => void
  onBack: () => void
}) {
  useEscapeKey(overlay ? onBack : undefined)
  const [rows, setRows] = useState(() => {
    const taken = new Set(existingNames)
    return response.datasets.map((entry) => ({
      entry,
      selected: true,
      name: uniqueAlias(entry.name, taken),
      reference: 'main',
    }))
  })

  const existingSet = new Set(existingNames)
  const selectedRows = rows.filter((row) => row.selected)
  const nameCounts = new Map<string, number>()
  for (const row of selectedRows) {
    nameCounts.set(row.name, (nameCounts.get(row.name) ?? 0) + 1)
  }

  const rowError = (name: string) => {
    if (!SQL_ALIAS_RE.test(name) || name === 'dataset') {
      return 'Use lowercase letters, digits, underscores; dataset is reserved'
    }
    if (existingSet.has(name)) {
      return 'Already exists in workspace'
    }
    if ((nameCounts.get(name) ?? 0) > 1) {
      return 'Duplicate SQL table name'
    }
    return ''
  }

  const hasValidationError = selectedRows.length === 0
    || selectedRows.some((row) => Boolean(rowError(row.name)))

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (hasValidationError || connecting) return
    onConfirm(selectedRows.map((row) => ({
      entry: row.entry,
      name: row.name,
      reference: row.reference,
    })))
  }

  return (
    <div className={overlay ? 'connector-overlay' : 'connector-screen'}>
      <section className="connector-card pack-review-card">
        <div className="connector-brand">
          <span className="brand-mark"><FolderOpen /></span>
          <strong>Lance Pack</strong>
        </div>
        <span className="eyebrow">
          {mode === 'add' ? 'Add datasets to workspace' : `Resolved ${response.datasets.length} Lance datasets`}
        </span>
        <h1>{mode === 'add' ? 'Review datasets to add' : 'Open dataset pack'}</h1>
        <p>
          Every selected dataset opens as its own entry point and is automatically registered as a SQL table across the workspace.
        </p>

        {response.expanded_folders.length > 0 && (
          <div className="pack-folder-banner">
            <FolderOpen size={14} />
            <span>Expanded folder: <code>{response.expanded_folders.join(', ')}</code></span>
          </div>
        )}

        <form onSubmit={submit}>
          <div className="pack-review-list">
            {rows.map((row, index) => {
              const validationError = row.selected ? rowError(row.name) : ''
              const branchNames = row.entry.catalog.branches.length > 0
                ? row.entry.catalog.branches.map((branch) => branch.name)
                : ['main']
              return (
                <div className={`pack-review-row ${row.selected ? '' : 'deselected'}`} key={row.entry.catalog.discovery_id}>
                  <input
                    type="checkbox"
                    aria-label={`Select ${row.entry.uri}`}
                    checked={row.selected}
                    onChange={(event) => setRows((current) => current.map((item, idx) => (
                      idx === index ? { ...item, selected: event.target.checked } : item
                    )))}
                  />
                  <div className="pack-review-main">
                    <div className="pack-review-inputs">
                      <label className="pack-alias-field">
                        <span>SQL name</span>
                        <input
                          value={row.name}
                          disabled={!row.selected || connecting}
                          spellCheck={false}
                          aria-invalid={Boolean(validationError)}
                          onChange={(event) => setRows((current) => current.map((item, idx) => (
                            idx === index ? { ...item, name: event.target.value } : item
                          )))}
                        />
                      </label>
                      <label className="pack-ref-field">
                        <span>Branch</span>
                        <select
                          value={row.reference}
                          disabled={!row.selected || connecting}
                          onChange={(event) => setRows((current) => current.map((item, idx) => (
                            idx === index ? { ...item, reference: event.target.value } : item
                          )))}
                        >
                          {branchNames.map((branch) => (
                            <option key={branch} value={branch}>{branch}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="pack-review-uri" title={row.entry.uri}>{row.entry.uri}</div>
                    {validationError && <div className="pack-review-err">{validationError}</div>}
                  </div>
                </div>
              )
            })}
          </div>

          <div className="pack-review-actions">
            <button type="button" className="connector-cancel inline" onClick={onBack} disabled={connecting}>
              Back
            </button>
            <button
              type="submit"
              className="connector-submit"
              disabled={hasValidationError || connecting}
            >
              {connecting ? <RefreshCw className="spin" size={16} /> : <ArrowRight size={16} />}
              {connecting
                ? 'Opening…'
                : mode === 'add'
                  ? `Add ${selectedRows.length} ${selectedRows.length === 1 ? 'dataset' : 'datasets'}`
                  : `Open ${selectedRows.length} ${selectedRows.length === 1 ? 'dataset' : 'datasets'}`}
            </button>
          </div>
        </form>

        {error && <div className="connector-error"><CircleAlert size={15} />{error}</div>}
      </section>
    </div>
  )
}

export function ReferenceBrowser({
  catalog,
  workspaceTables,
  overlay,
  onConnected,
  onBack,
}: {
  catalog: ReferenceCatalog
  workspaceTables?: WorkspaceTableRef[]
  overlay?: boolean
  onConnected: (dataset: ConnectedDataset) => void
  onBack: () => void
}) {
  useEscapeKey(overlay ? onBack : undefined)
  const [error, setError] = useState('')
  const [connecting, setConnecting] = useState('')

  const select = (reference: string) => {
    setConnecting(reference)
    setError('')
    connectReference(catalog.discovery_id, reference, undefined, workspaceTables)
      .then(onConnected)
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setConnecting(''))
  }

  return (
    <div className={overlay ? 'connector-overlay' : 'connector-screen'}>
      <section className="connector-card reference-browser">
        <div className="connector-brand"><span className="brand-mark"><GitBranch /></span><strong>Dataset reference</strong></div>
        <span className="eyebrow">{overlay ? 'Switch snapshot' : 'Choose a snapshot'}</span>
        <h1>Snapshot lineage</h1>
        <p className="reference-dataset-uri">{catalog.uri}</p>
        <LineageGraph catalog={catalog} connecting={connecting} onSelect={select} />
        {error && <div className="connector-error"><CircleAlert size={15} />{error}</div>}
        <button className="connector-cancel" onClick={onBack}>{overlay ? 'Cancel' : 'Back to dataset location'}</button>
      </section>
    </div>
  )
}
