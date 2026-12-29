import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Braces,
  ChevronDown,
  Database,
  GitBranch,
  HardDrive,
  Image as ImageIcon,
  Network,
  Plus,
  Rows3,
  Search,
  X,
} from 'lucide-react'
import {
  attachWorkspaceTable,
  connectedUrl,
  connectReference,
  detachWorkspaceTable,
  errorMessage,
  isAbortError,
  requestJson,
} from './api'
import {
  DatasetConnector,
  PackReview,
  ReferenceBrowser,
  type PackSelectionItem,
} from './components/DatasetConnector'
import { FileDataView } from './components/DataViews'
import { FileTree } from './components/FileTree'
import { Overview } from './components/Overview'
import { PackRelationsView } from './components/PackRelationsView'
import { DatasetQueryView } from './components/SqlQueryView'
import { inferPackRelations } from './packRelations'
import type {
  ConnectedDataset,
  DatasetInfo,
  FileEntry,
  FilesPage,
  ReferenceCatalog,
  ResolveResponse,
  Selection,
  WorkspaceDataset,
  WorkspaceTableRef,
} from './types'

const FILES_PAGE_SIZE = 500

const hasBlobColumns = (dataset: DatasetInfo) =>
  dataset.schema.some(
    (field) =>
      field.media
      || field.metadata?.['lance-encoding:blob'] === 'true'
      || field.metadata?.['lance:blob'] === 'true'
      || field.data_type.toLowerCase().includes('blob'),
  )

function deriveClientAlias(uri: string, used: Set<string>): string {
  const trimmed = uri.replace(/\/+$/, '')
  const segment = trimmed.split('/').pop() ?? 'table'
  const stem = segment.replace(/\.lance$/i, '')
  let base = stem
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!base || base === 'dataset') base = 'table'
  if (/^[0-9]/.test(base)) base = `t_${base}`
  base = base.slice(0, 63)
  let candidate = base
  let suffix = 2
  while (used.has(candidate)) {
    const tag = `_${suffix}`
    candidate = `${base.slice(0, 63 - tag.length)}${tag}`
    suffix += 1
  }
  used.add(candidate)
  return candidate
}

interface PendingPackState {
  resolved: ResolveResponse
  mode: 'open' | 'add'
}

function App() {
  const [workspace, setWorkspace] = useState<WorkspaceDataset[]>([])
  const [activeId, setActiveId] = useState('')
  const [pendingCatalog, setPendingCatalog] = useState<ReferenceCatalog>()
  const [pendingPack, setPendingPack] = useState<PendingPackState>()
  const [files, setFiles] = useState<FileEntry[]>([])
  const [nextFileOffset, setNextFileOffset] = useState<number | null>(null)
  const [loadingFiles, setLoadingFiles] = useState(false)
  const [filesRequested, setFilesRequested] = useState(false)
  const [filesError, setFilesError] = useState('')
  const [selection, setSelection] = useState<Selection>({ type: 'overview' })
  const [showRelations, setShowRelations] = useState(false)
  const [mode, setMode] = useState<'infra' | 'user'>('user')
  const [appliedSql, setAppliedSql] = useState('')
  const [sqlRunKey, setSqlRunKey] = useState(0)
  const [sqlTablesRevision, setSqlTablesRevision] = useState(0)
  const [showConnector, setShowConnector] = useState(true)
  const [connectorMode, setConnectorMode] = useState<'open' | 'add'>('open')
  const [showReference, setShowReference] = useState(false)
  const [packConnecting, setPackConnecting] = useState(false)
  const [packError, setPackError] = useState('')

  const fileRequest = useRef<AbortController | undefined>(undefined)
  const fileGeneration = useRef(0)
  const loadingFilesRef = useRef(false)
  const datasetUri = useRef('')
  const workspaceRef = useRef<WorkspaceDataset[]>(workspace)
  workspaceRef.current = workspace

  const activeEntry = workspace.find((entry) => entry.id === activeId) ?? workspace[0]
  const connection = activeEntry?.connection
  const catalog = activeEntry?.catalog
  const info = connection?.dataset
  const connectionId = connection?.connection_id

  const packRelations = useMemo(
    () => (
      workspace.length >= 2
        ? inferPackRelations(workspace.map((entry) => ({ name: entry.name, dataset: entry.connection.dataset })))
        : []
    ),
    [workspace],
  )
  const hasPack = workspace.length >= 2
  const relationsActive = hasPack && (mode === 'infra' ? selection.type === 'relations' : showRelations)

  const resetFilesState = useCallback(() => {
    fileRequest.current?.abort()
    fileRequest.current = undefined
    ++fileGeneration.current
    loadingFilesRef.current = false
    setLoadingFiles(false)
    setFilesRequested(false)
    setFilesError('')
    setFiles([])
    setNextFileOffset(null)
  }, [])

  useEffect(() => {
    const reconnect = () => {
      setShowReference(false)
      setPendingPack(undefined)
      setConnectorMode('open')
      setShowConnector(true)
    }
    window.addEventListener('lance-connection-expired', reconnect)
    return () => window.removeEventListener('lance-connection-expired', reconnect)
  }, [])

  const loadFiles = useCallback(async (id: string, offset: number, append: boolean) => {
    if (!append) fileRequest.current?.abort()
    const controller = new AbortController()
    fileRequest.current = controller
    const generation = append ? fileGeneration.current : ++fileGeneration.current
    loadingFilesRef.current = true
    setLoadingFiles(true)
    try {
      const page = await requestJson<FilesPage>(
        connectedUrl(`/api/files?offset=${offset}&limit=${FILES_PAGE_SIZE}`, id),
        { signal: controller.signal },
      )
      if (generation !== fileGeneration.current) return
      setFilesError('')
      if (append) {
        setFiles((current) => [...current, ...page.entries])
        setNextFileOffset(page.next_offset)
        return
      }
      setFiles(page.entries)
      setNextFileOffset(page.next_offset)
    } catch (reason) {
      if (generation === fileGeneration.current && !isAbortError(reason)) setFilesError(errorMessage(reason))
    } finally {
      if (generation === fileGeneration.current) {
        fileRequest.current = undefined
        loadingFilesRef.current = false
        setLoadingFiles(false)
      }
    }
  }, [])

  const connectedSingle = useCallback((
    nextConnection: ConnectedDataset,
    nextCatalog?: ReferenceCatalog,
    explicitName?: string,
  ) => {
    resetFilesState()
    if (nextConnection.dataset.uri !== datasetUri.current) setAppliedSql('')
    datasetUri.current = nextConnection.dataset.uri
    const resolvedCatalog: ReferenceCatalog = nextCatalog ?? {
      discovery_id: nextConnection.connection_id,
      uri: nextConnection.dataset.uri,
      branches: [],
      tags: [],
    }
    const used = new Set<string>()
    const name = explicitName ?? deriveClientAlias(nextConnection.dataset.uri, used)
    const entry: WorkspaceDataset = {
      id: nextConnection.connection_id,
      name,
      catalog: resolvedCatalog,
      connection: nextConnection,
    }
    setWorkspace([entry])
    setActiveId(entry.id)
    setPendingCatalog(undefined)
    setPendingPack(undefined)
    setSelection({ type: 'overview' })
    setShowRelations(false)
    setShowConnector(false)
    setShowReference(false)
    setSqlTablesRevision((n) => n + 1)
  }, [resetFilesState])

  const connectWorkspaceSelection = useCallback(async (
    chosen: PackSelectionItem[],
    packMode: 'open' | 'add',
    signal?: AbortSignal,
  ) => {
    if (chosen.length === 0) return
    setPackConnecting(true)
    setPackError('')
    try {
      const existingEntries = packMode === 'add' ? workspaceRef.current : []
      const existingRefs: WorkspaceTableRef[] = existingEntries.map((entry) => ({
        name: entry.name,
        source_connection_id: entry.connection.connection_id,
      }))
      const connections = await Promise.all(
        chosen.map((item) => {
          const siblingRefs: WorkspaceTableRef[] = [
            ...existingRefs,
            ...chosen.map((other) => ({
              name: other.name,
              discovery_id: other.entry.catalog.discovery_id,
              reference: other.reference,
            })),
          ]
          return connectReference(
            item.entry.catalog.discovery_id,
            item.reference,
            signal,
            siblingRefs.length > 1 ? siblingRefs : undefined,
          )
        }),
      )
      const newEntries: WorkspaceDataset[] = chosen.map((item, idx) => ({
        id: connections[idx].connection_id,
        name: item.name,
        catalog: item.entry.catalog,
        connection: connections[idx],
      }))

      if (packMode === 'add' && existingEntries.length > 0) {
        await Promise.allSettled([
          ...existingEntries.flatMap((existing) =>
            newEntries.map((added) =>
              attachWorkspaceTable(existing.id, added.name, added.connection.connection_id),
            ),
          ),
          ...(existingEntries.length === 1
            ? [
                attachWorkspaceTable(
                  existingEntries[0].id,
                  existingEntries[0].name,
                  existingEntries[0].connection.connection_id,
                ).catch(() => undefined),
              ]
            : []),
        ])
      }

      const nextWorkspace = packMode === 'add' ? [...existingEntries, ...newEntries] : newEntries
      const nextActive = newEntries[0]
      resetFilesState()
      if (nextActive.connection.dataset.uri !== datasetUri.current) setAppliedSql('')
      datasetUri.current = nextActive.connection.dataset.uri
      setWorkspace(nextWorkspace)
      setActiveId(nextActive.id)
      setPendingCatalog(undefined)
      setPendingPack(undefined)
      setSelection({ type: 'overview' })
      setShowRelations(false)
      setShowConnector(false)
      setShowReference(false)
      setSqlTablesRevision((n) => n + 1)
    } catch (reason) {
      if (!signal?.aborted) setPackError(errorMessage(reason))
    } finally {
      if (!signal?.aborted) setPackConnecting(false)
    }
  }, [resetFilesState])

  const handleReferenceConnected = useCallback(async (
    nextConnection: ConnectedDataset,
    nextCatalog?: ReferenceCatalog,
  ) => {
    if (connectorMode === 'add' && workspace.length > 0 && pendingCatalog) {
      const used = new Set(workspace.map((entry) => entry.name))
      const alias = deriveClientAlias(nextConnection.dataset.uri, used)
      const added: WorkspaceDataset = {
        id: nextConnection.connection_id,
        name: alias,
        catalog: nextCatalog ?? pendingCatalog,
        connection: nextConnection,
      }
      await Promise.allSettled([
        ...workspace.map((existing) =>
          attachWorkspaceTable(existing.id, added.name, added.connection.connection_id),
        ),
        attachWorkspaceTable(added.id, added.name, added.connection.connection_id),
        ...(workspace.length === 1
          ? [attachWorkspaceTable(workspace[0].id, workspace[0].name, workspace[0].connection.connection_id)]
          : []),
      ])
      resetFilesState()
      datasetUri.current = nextConnection.dataset.uri
      setAppliedSql('')
      setWorkspace((current) => [...current, added])
      setActiveId(added.id)
      setPendingCatalog(undefined)
      setShowReference(false)
      setShowConnector(false)
      setShowRelations(false)
      setSelection({ type: 'overview' })
      setConnectorMode('open')
      setSqlTablesRevision((n) => n + 1)
      return
    }

    if (!pendingCatalog && activeEntry && workspace.length >= 2) {
      const updatedEntry: WorkspaceDataset = {
        ...activeEntry,
        id: nextConnection.connection_id,
        connection: nextConnection,
        catalog: nextCatalog ?? activeEntry.catalog,
      }
      const siblings = workspace.filter((entry) => entry.id !== activeEntry.id)
      await Promise.allSettled([
        ...siblings.map(async (sibling) => {
          await detachWorkspaceTable(sibling.id, updatedEntry.name).catch(() => undefined)
          await attachWorkspaceTable(sibling.id, updatedEntry.name, updatedEntry.connection.connection_id)
        }),
        attachWorkspaceTable(updatedEntry.id, updatedEntry.name, updatedEntry.connection.connection_id),
      ])
      resetFilesState()
      datasetUri.current = nextConnection.dataset.uri
      setWorkspace((current) =>
        current.map((entry) => (entry.id === activeEntry.id ? updatedEntry : entry)),
      )
      setActiveId(updatedEntry.id)
      setShowReference(false)
      setSelection({ type: 'overview' })
      setSqlTablesRevision((n) => n + 1)
      return
    }

    connectedSingle(nextConnection, nextCatalog)
  }, [activeEntry, connectedSingle, connectorMode, pendingCatalog, resetFilesState, workspace])

  const selectWorkspaceEntry = useCallback((entry: WorkspaceDataset) => {
    if (entry.id !== activeId) {
      resetFilesState()
      datasetUri.current = entry.connection.dataset.uri
      setAppliedSql('')
      setActiveId(entry.id)
    }
    setShowRelations(false)
    if (selection.type === 'relations' || selection.type === 'file') {
      setSelection({ type: 'overview' })
    }
  }, [activeId, resetFilesState, selection.type])

  const removeWorkspaceEntry = useCallback(async (entryId: string) => {
    if (workspace.length <= 1) return
    const target = workspace.find((entry) => entry.id === entryId)
    if (!target) return
    const remaining = workspace.filter((entry) => entry.id !== entryId)
    await Promise.allSettled(
      remaining.map((other) => detachWorkspaceTable(other.id, target.name)),
    )
    setWorkspace(remaining)
    if (activeId === entryId) {
      const next = remaining[0]
      resetFilesState()
      datasetUri.current = next.connection.dataset.uri
      setAppliedSql('')
      setActiveId(next.id)
    }
    if (remaining.length < 2) {
      setShowRelations(false)
      if (selection.type === 'relations') setSelection({ type: 'overview' })
    }
    setSqlTablesRevision((n) => n + 1)
  }, [activeId, resetFilesState, selection.type, workspace])

  const openRelationsView = useCallback(() => {
    if (mode === 'infra') {
      setSelection({ type: 'relations' })
    } else {
      setShowRelations(true)
    }
  }, [mode])

  const runJoinSqlFromRelations = useCallback((targetDatasetId: string, sql: string) => {
    const target = workspace.find((entry) => entry.id === targetDatasetId) ?? activeEntry
    if (target && target.id !== activeId) {
      resetFilesState()
      datasetUri.current = target.connection.dataset.uri
      setActiveId(target.id)
    }
    setAppliedSql(sql)
    setSqlRunKey((n) => n + 1)
    setShowRelations(false)
    if (mode === 'infra') {
      setSelection({ type: 'sql' })
    }
  }, [activeEntry, activeId, mode, resetFilesState, workspace])

  // Listing storage is only needed in Infra mode and must not delay dataset use.
  useEffect(() => {
    if (!connectionId || mode !== 'infra' || filesRequested) return
    setFilesRequested(true)
    void loadFiles(connectionId, 0, false)
  }, [connectionId, mode, filesRequested, loadFiles])

  useEffect(() => () => {
    ++fileGeneration.current
    fileRequest.current?.abort()
  }, [])

  const loadMoreFiles = () => {
    if (!connection || nextFileOffset === null || loadingFilesRef.current || filesError) return
    void loadFiles(connection.connection_id, nextFileOffset, true)
  }

  const discovered = (nextCatalog: ReferenceCatalog) => {
    setPendingCatalog(nextCatalog)
    setShowConnector(false)
    if (info) setShowReference(true)
  }

  const resolvedPack = (response: ResolveResponse) => {
    setPackError('')
    setPendingPack({ resolved: response, mode: connectorMode })
    setShowConnector(false)
  }

  const existingAliases = useMemo(
    () => (pendingPack?.mode === 'add' ? workspace.map((entry) => entry.name) : []),
    [pendingPack?.mode, workspace],
  )

  const referenceWorkspaceTables = useMemo<WorkspaceTableRef[] | undefined>(() => {
    if (!activeEntry || workspace.length < 2) return undefined
    if (connectorMode === 'add' && pendingCatalog) {
      return workspace.map((entry) => ({
        name: entry.name,
        source_connection_id: entry.connection.connection_id,
      }))
    }
    if (!pendingCatalog) {
      return workspace
        .filter((entry) => entry.id !== activeEntry.id)
        .map((entry) => ({
          name: entry.name,
          source_connection_id: entry.connection.connection_id,
        }))
    }
    return undefined
  }, [activeEntry, connectorMode, pendingCatalog, workspace])

  if (!info && showConnector) {
    return (
      <DatasetConnector
        mode={connectorMode}
        onDiscovered={discovered}
        onResolvedPack={resolvedPack}
      />
    )
  }
  if (!info && pendingPack) {
    return (
      <PackReview
        response={pendingPack.resolved}
        mode={pendingPack.mode}
        connecting={packConnecting}
        error={packError}
        onConfirm={(chosen) => void connectWorkspaceSelection(chosen, pendingPack.mode)}
        onBack={() => {
          setPendingPack(undefined)
          setPackError('')
          setShowConnector(true)
        }}
      />
    )
  }
  if (!info && pendingCatalog) {
    return (
      <ReferenceBrowser
        catalog={pendingCatalog}
        onConnected={(nextConnection) => void handleReferenceConnected(nextConnection, pendingCatalog)}
        onBack={() => { setPendingCatalog(undefined); setShowConnector(true) }}
      />
    )
  }
  if (!info || !connectionId) {
    return <DatasetConnector onDiscovered={discovered} onResolvedPack={resolvedPack} />
  }

  const selectedFile = selection.type === 'file' ? selection.file : undefined
  const sqlTablesKey = `${connectionId}:${sqlTablesRevision}`

  return (
    <div className={`app-shell ${mode === 'user' ? 'user-mode' : ''} ${hasPack ? 'has-workspace-bar' : ''}`}>
      <header className="topbar">
        <button className="brand" onClick={() => { setShowRelations(false); setSelection({ type: 'overview' }) }}>
          <span className="brand-mark"><Database size={18} /></span>
          <span><strong>Lance</strong> Inspector</span>
        </button>
        <div className="dataset-uri"><span className="status-dot" />{info.uri}</div>
        <div className="top-meta">
          <button
            className="change-dataset"
            onClick={() => {
              setConnectorMode('add')
              setShowConnector(true)
            }}
            title="Add another dataset or Lance pack folder to this workspace for cross-table SQL and ER relations"
          >
            <Plus size={14} />Add dataset
          </button>
          <button
            className="change-dataset"
            onClick={() => {
              setConnectorMode('open')
              setShowConnector(true)
            }}
          >
            <HardDrive size={14} />Open dataset
          </button>
          <button
            className="reference-switch"
            onClick={() => {
              setPendingCatalog(undefined)
              setConnectorMode('open')
              setShowReference(true)
            }}
            title="Choose a branch, version, or tag"
          >
            <GitBranch size={14} />{info.branch} · version {info.version}<ChevronDown size={13} />
          </button>
          <div className="mode-switch" role="group" aria-label="Inspector mode">
            <button className={mode === 'infra' ? 'active' : ''} onClick={() => setMode('infra')} title="Show storage internals">
              <Braces size={13} />Infra
            </button>
            <button className={mode === 'user' ? 'active' : ''} onClick={() => setMode('user')} title="Show dataset rows only">
              <Rows3 size={13} />User
            </button>
          </div>
        </div>
      </header>
      {hasPack && (
        <nav className="workspace-bar" aria-label="Workspace datasets">
          <span className="workspace-bar-label">Pack · {workspace.length} tables</span>
          <div className="workspace-tabs" role="tablist">
            {workspace.map((entry) => {
              const isSelected = !relationsActive && entry.id === activeEntry?.id
              return (
                <div key={entry.id} className={`workspace-tab-wrap ${isSelected ? 'active' : ''}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className="workspace-tab"
                    onClick={() => selectWorkspaceEntry(entry)}
                    title={`${entry.name} (${entry.connection.dataset.uri})`}
                  >
                    <Database size={12} />
                    <strong>{entry.name}</strong>
                    {hasBlobColumns(entry.connection.dataset) && (
                      <span className="workspace-tab-blob" title="Contains Blob V2 columns"><ImageIcon size={11} /></span>
                    )}
                    <small>v{entry.connection.dataset.version} · {entry.connection.dataset.rows.toLocaleString()}</small>
                  </button>
                  <button
                    type="button"
                    className="workspace-tab-close"
                    aria-label={`Remove ${entry.name} from workspace`}
                    title={`Remove ${entry.name}`}
                    onClick={() => void removeWorkspaceEntry(entry.id)}
                  >
                    <X size={11} />
                  </button>
                </div>
              )
            })}
          </div>
          <div className="workspace-bar-actions">
            <button
              type="button"
              className={`workspace-relations-btn ${relationsActive ? 'active' : ''}`}
              onClick={openRelationsView}
              title="Inspect table relationships (ER graph) across this pack"
            >
              <Network size={13} />
              <span>Relations</span>
              <small>{packRelations.length}</small>
            </button>
            <button
              type="button"
              className="workspace-add-btn"
              onClick={() => {
                setConnectorMode('add')
                setShowConnector(true)
              }}
              title="Add another dataset or pack folder"
            >
              <Plus size={13} />
              <span>Add</span>
            </button>
          </div>
        </nav>
      )}
      {mode === 'infra' && (
        <aside className="sidebar">
          <div className="sidebar-label">Views</div>
          <nav className="sidebar-views">
            <button className={`dataset-root ${selection.type === 'overview' ? 'selected' : ''}`} onClick={() => setSelection({ type: 'overview' })}>
              <Database size={16} /><span>Dataset root</span><small>{info.rows} rows</small>
            </button>
            <button className={`dataset-root ${selection.type === 'sql' ? 'selected' : ''}`} onClick={() => setSelection({ type: 'sql' })}>
              <Search size={16} /><span>SQL query</span><small>{hasPack ? `${workspace.length} tables` : 'read only'}</small>
            </button>
            {hasPack && (
              <button className={`dataset-root ${selection.type === 'relations' ? 'selected' : ''}`} onClick={() => setSelection({ type: 'relations' })}>
                <Network size={16} /><span>Pack relations</span><small>{packRelations.length} links</small>
              </button>
            )}
          </nav>
          <div className="sidebar-label">Storage files <span>{files.length}</span></div>
          {filesError && <div role="alert">{filesError}<button disabled={loadingFiles} onClick={() => void loadFiles(connectionId, nextFileOffset ?? 0, nextFileOffset !== null)}>Retry file listing</button></div>}
          <FileTree
            files={files}
            selected={selectedFile?.path}
            hasMore={nextFileOffset !== null}
            loading={loadingFiles}
            onSelect={(file) => setSelection({ type: 'file', file })}
            onLoadMore={() => void loadMoreFiles()}
          />
          <div className="sidebar-footer"><Braces size={14} /><span>Lance format inspector</span></div>
        </aside>
      )}
      <main className="content">
        {relationsActive ? (
          <PackRelationsView
            workspace={workspace}
            activeId={activeEntry?.id ?? ''}
            onSelectDataset={(datasetId) => {
              const target = workspace.find((entry) => entry.id === datasetId)
              if (target) selectWorkspaceEntry(target)
            }}
            onRunJoinSql={runJoinSqlFromRelations}
            onAddDataset={() => {
              setConnectorMode('add')
              setShowConnector(true)
            }}
          />
        ) : mode === 'user' ? (
          <DatasetQueryView
            info={info}
            mode="user"
            connectionId={connectionId}
            sql={appliedSql}
            sqlRunKey={sqlRunKey}
            sqlTablesKey={sqlTablesKey}
            onApply={setAppliedSql}
          />
        ) : (
          <>
            {selection.type === 'overview' && <Overview info={info} catalog={catalog} />}
            {selection.type === 'sql' && (
              <DatasetQueryView
                info={info}
                mode="infra"
                connectionId={connectionId}
                sql={appliedSql}
                sqlRunKey={sqlRunKey}
                sqlTablesKey={sqlTablesKey}
                onApply={setAppliedSql}
              />
            )}
            {selectedFile && <FileDataView info={info} file={selectedFile} connectionId={connectionId} />}
          </>
        )}
      </main>
      {showConnector && (
        <DatasetConnector
          currentUri={connectorMode === 'open' ? info.uri : undefined}
          mode={connectorMode}
          onDiscovered={discovered}
          onResolvedPack={resolvedPack}
          onCancel={() => {
            setShowConnector(false)
            setConnectorMode('open')
          }}
        />
      )}
      {pendingPack && !showConnector && (
        <PackReview
          response={pendingPack.resolved}
          mode={pendingPack.mode}
          existingNames={existingAliases}
          overlay
          connecting={packConnecting}
          error={packError}
          onConfirm={(chosen) => void connectWorkspaceSelection(chosen, pendingPack.mode)}
          onBack={() => {
            setPendingPack(undefined)
            setPackError('')
            setShowConnector(true)
          }}
        />
      )}
      {showReference && (pendingCatalog ?? catalog) && (
        <ReferenceBrowser
          catalog={(pendingCatalog ?? catalog)!}
          workspaceTables={referenceWorkspaceTables}
          overlay
          onConnected={(nextConnection) => void handleReferenceConnected(nextConnection, pendingCatalog ?? catalog)}
          onBack={() => {
            setPendingCatalog(undefined)
            setShowReference(false)
            setConnectorMode('open')
          }}
        />
      )}
    </div>
  )
}

export default App
