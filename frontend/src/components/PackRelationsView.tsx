import { useMemo, useState } from 'react'
import {
  ArrowRight,
  Database,
  FileImage,
  Layers,
  ListTree,
  Play,
  Plus,
} from 'lucide-react'
import {
  buildJoinSql,
  formatRelationLabel,
  inferPackRelations,
  type PackRelation,
} from '../packRelations'
import type { WorkspaceDataset } from '../types'
import { PageHeading } from '../ui'

type IndexEntry = WorkspaceDataset['connection']['dataset']['indices'][number]

const CARD_WIDTH = 320
const CARD_HEADER_H = 74
const COL_ROW_H = 22
const MAX_VISIBLE_COLS = 7
const COL_GAP = 168
const ROW_GAP = 64
const CANVAS_PAD = 28

type PositionedNode = {
  entry: WorkspaceDataset
  indicesByCol: Map<string, IndexEntry[]>
  linkedCols: Set<string>
  visibleCols: WorkspaceDataset['connection']['dataset']['schema']
  hiddenColCount: number
  x: number
  y: number
  width: number
  height: number
}

function shortType(raw: string, isMedia?: boolean) {
  if (isMedia) return 'blob v2'
  return raw
    .replaceAll('LargeUtf8', 'string')
    .replaceAll('Utf8', 'string')
    .replaceAll('LargeBinary', 'binary')
    .replaceAll('UInt64', 'u64')
    .replaceAll('UInt32', 'u32')
    .replaceAll('Int64', 'i64')
    .replaceAll('Int32', 'i32')
    .replaceAll('Float64', 'f64')
    .replaceAll('Float32', 'f32')
    .replaceAll('Boolean', 'bool')
}

function shortIndexLabel(indexType?: string): string {
  if (!indexType) return 'IDX'
  const normalized = indexType.trim().toUpperCase()
  if (normalized.includes('BTREE')) return 'BTREE'
  if (normalized.includes('BITMAP')) return 'BITMAP'
  if (normalized.includes('INVERTED') || normalized.includes('FTS')) return 'FTS'
  if (normalized.includes('LABEL_LIST') || normalized.includes('LABELLIST')) return 'LABEL'
  if (normalized.includes('NGRAM')) return 'NGRAM'
  if (normalized.includes('ZONEMAP')) return 'ZONE'
  if (normalized.includes('IVF')) return 'VEC'
  if (normalized.includes('SCALAR')) return 'IDX'
  return normalized.slice(0, 7)
}

function layoutNodes(
  workspace: WorkspaceDataset[],
  relations: PackRelation[],
): { nodes: PositionedNode[]; width: number; height: number } {
  const linkedColsByTable = new Map<string, Set<string>>()
  const inDegree = new Map<string, number>()
  const outDegree = new Map<string, number>()
  for (const item of workspace) {
    linkedColsByTable.set(item.name, new Set())
    inDegree.set(item.name, 0)
    outDegree.set(item.name, 0)
  }
  for (const rel of relations) {
    linkedColsByTable.get(rel.fromTable)?.add(rel.fromColumn)
    linkedColsByTable.get(rel.toTable)?.add(rel.toColumn)
    outDegree.set(rel.fromTable, (outDegree.get(rel.fromTable) ?? 0) + 1)
    inDegree.set(rel.toTable, (inDegree.get(rel.toTable) ?? 0) + 1)
  }

  // Order hub tables first, then fact/slice tables, then sidecars for readable left-to-right flow.
  const ordered = [...workspace].sort((a, b) => {
    const score = (name: string) => {
      const inc = inDegree.get(name) ?? 0
      const out = outDegree.get(name) ?? 0
      if (inc > out) return 0
      if (out > 0) return 1
      return 2
    }
    return score(a.name) - score(b.name) || a.name.localeCompare(b.name)
  })

  const colsPerRow = ordered.length <= 3 ? ordered.length : Math.min(3, Math.ceil(Math.sqrt(ordered.length)))
  const rawNodes = ordered.map((entry) => {
    const ds = entry.connection.dataset
    const linkedCols = linkedColsByTable.get(entry.name) ?? new Set<string>()
    const indicesByCol = new Map<string, IndexEntry[]>()
    for (const idx of ds.indices) {
      for (const fieldName of idx.fields) {
        const list = indicesByCol.get(fieldName) ?? []
        list.push(idx)
        indicesByCol.set(fieldName, list)
      }
    }

    // Prioritize indexed columns, Blob columns, and join-linked columns in the card preview.
    const prioritized = [...ds.schema].sort((a, b) => {
      const rank = (col: typeof a) => {
        if (indicesByCol.has(col.name)) return 0
        if (col.media) return 1
        if (linkedCols.has(col.name)) return 2
        return 3
      }
      return rank(a) - rank(b)
    })
    const visibleCols = prioritized.slice(0, MAX_VISIBLE_COLS)
    const hiddenColCount = Math.max(0, ds.schema.length - visibleCols.length)
    const footerH = hiddenColCount > 0 ? 22 : 8
    const height = CARD_HEADER_H + Math.max(1, visibleCols.length) * COL_ROW_H + footerH
    return {
      entry,
      indicesByCol,
      linkedCols,
      visibleCols,
      hiddenColCount,
      width: CARD_WIDTH,
      height,
    }
  })

  // Compute row heights so cards in each grid row align cleanly.
  const rowCount = Math.ceil(rawNodes.length / Math.max(1, colsPerRow))
  const rowHeights = Array.from({ length: rowCount }, (_, rowIdx) => {
    const slice = rawNodes.slice(rowIdx * colsPerRow, (rowIdx + 1) * colsPerRow)
    return Math.max(...slice.map((node) => node.height), 140)
  })

  const nodes: PositionedNode[] = rawNodes.map((node, index) => {
    const col = index % colsPerRow
    const row = Math.floor(index / colsPerRow)
    const x = CANVAS_PAD + col * (CARD_WIDTH + COL_GAP)
    const y = CANVAS_PAD + rowHeights.slice(0, row).reduce((sum, h) => sum + h + ROW_GAP, 0)
    return { ...node, x, y }
  })

  const width = Math.max(
    680,
    CANVAS_PAD * 2 + colsPerRow * CARD_WIDTH + Math.max(0, colsPerRow - 1) * COL_GAP,
  )
  const height = Math.max(
    240,
    CANVAS_PAD * 2 + rowHeights.reduce((sum, h) => sum + h, 0) + Math.max(0, rowCount - 1) * ROW_GAP,
  )
  return { nodes, width, height }
}

function edgePath(from: PositionedNode, to: PositionedNode, offsetIndex: number) {
  const fromCx = from.x + from.width / 2
  const toCx = to.x + to.width / 2
  const sameRow = Math.abs(from.y - to.y) < 40
  const curveOffset = (offsetIndex % 2 === 0 ? 1 : -1) * (14 + Math.floor(offsetIndex / 2) * 18)

  if (sameRow) {
    const goingRight = toCx >= fromCx
    const x1 = goingRight ? from.x + from.width : from.x
    const x2 = goingRight ? to.x : to.x + to.width
    const y1 = from.y + Math.min(from.height - 20, CARD_HEADER_H + 14 + offsetIndex * 14)
    const y2 = to.y + Math.min(to.height - 20, CARD_HEADER_H + 14 + offsetIndex * 14)
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.45)
    const c1x = goingRight ? x1 + dx : x1 - dx
    const c2x = goingRight ? x2 - dx : x2 + dx
    const midX = (x1 + x2) / 2
    const midY = (y1 + y2) / 2 + (Math.abs(toCx - fromCx) > CARD_WIDTH + COL_GAP + 20 ? -36 + curveOffset : curveOffset * 0.4)
    if (Math.abs(toCx - fromCx) > CARD_WIDTH + COL_GAP + 20) {
      const arcY = Math.min(from.y, to.y) - 26 - offsetIndex * 12
      return {
        d: `M ${x1} ${y1} C ${c1x} ${arcY}, ${c2x} ${arcY}, ${x2} ${y2}`,
        labelX: midX,
        labelY: arcY + 6,
      }
    }
    return {
      d: `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`,
      labelX: midX,
      labelY: midY,
    }
  }

  const goingDown = to.y > from.y
  const x1 = fromCx + curveOffset
  const y1 = goingDown ? from.y + from.height : from.y
  const x2 = toCx - curveOffset * 0.5
  const y2 = goingDown ? to.y : to.y + to.height
  const dy = Math.max(36, Math.abs(y2 - y1) * 0.5)
  const c1y = goingDown ? y1 + dy : y1 - dy
  const c2y = goingDown ? y2 - dy : y2 + dy
  return {
    d: `M ${x1} ${y1} C ${x1} ${c1y}, ${x2} ${c2y}, ${x2} ${y2}`,
    labelX: (x1 + x2) / 2,
    labelY: (y1 + y2) / 2,
  }
}

export function PackRelationsView({
  workspace,
  activeId,
  onSelectDataset,
  onRunJoinSql,
  onAddDataset,
}: {
  workspace: WorkspaceDataset[]
  activeId: string
  onSelectDataset: (id: string) => void
  onRunJoinSql: (targetDatasetId: string, sql: string) => void
  onAddDataset: () => void
}) {
  const [hoveredTable, setHoveredTable] = useState<string>()
  const [hoveredEdge, setHoveredEdge] = useState<string>()

  const summaries = useMemo(
    () => workspace.map((item) => ({ name: item.name, dataset: item.connection.dataset })),
    [workspace],
  )
  const relations = useMemo(() => inferPackRelations(summaries), [summaries])
  const { nodes, width, height } = useMemo(
    () => layoutNodes(workspace, relations),
    [workspace, relations],
  )
  const nodeByName = useMemo(
    () => new Map(nodes.map((node) => [node.entry.name, node])),
    [nodes],
  )

  const totalRows = workspace.reduce((sum, item) => sum + item.connection.dataset.rows, 0)
  const totalIndices = workspace.reduce((sum, item) => sum + item.connection.dataset.indices.length, 0)

  const runJoin = (rel: PackRelation) => {
    const fromEntry = workspace.find((item) => item.name === rel.fromTable)
    const toEntry = workspace.find((item) => item.name === rel.toTable)
    if (!fromEntry || !toEntry) return
    const sql = buildJoinSql(
      { name: fromEntry.name, dataset: fromEntry.connection.dataset },
      { name: toEntry.name, dataset: toEntry.connection.dataset },
      rel,
    )
    onRunJoinSql(fromEntry.id, sql)
  }

  return (
    <div className="page wide-page pack-relations-page">
      <PageHeading
        eyebrow={`Pack workspace · ${workspace.length} datasets`}
        title="Pack relations"
        subtitle="Inspect indices, Blob V2 columns, and joinable links across datasets, or run a cross-table SQL JOIN directly."
        badge={(
          <div className="pack-heading-actions">
            <span className="count-badge">
              {totalRows.toLocaleString()} rows · {totalIndices} {totalIndices === 1 ? 'index' : 'indices'} · {relations.length} {relations.length === 1 ? 'link' : 'links'}
            </span>
            <button type="button" className="pack-add-inline" onClick={onAddDataset}>
              <Plus size={14} />Add dataset
            </button>
          </div>
        )}
      />

      <section className="panel pack-graph-panel">
        <div className="panel-title">
          <div>
            <span className="eyebrow">Workspace overview</span>
            <h2>Dataset graph</h2>
          </div>
          <span className="count-badge">All {workspace.length} tables auto-registered in SQL</span>
        </div>

        <div className="pack-er-scroll">
          <div className="pack-er-stage" style={{ width, height }}>
            <svg
              className="pack-er-svg"
              width={width}
              height={height}
              viewBox={`0 0 ${width} ${height}`}
              aria-label="Lance pack dataset relationship graph"
            >
              <defs>
                <marker id="er-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="currentColor" />
                </marker>
              </defs>
              {relations.map((rel, index) => {
                const from = nodeByName.get(rel.fromTable)
                const to = nodeByName.get(rel.toTable)
                if (!from || !to) return null
                const { d, labelX, labelY } = edgePath(from, to, index)
                const label = formatRelationLabel(rel)
                const labelWidth = Math.max(58, label.length * 6.2 + 16)
                const highlighted = hoveredEdge === rel.id
                  || hoveredTable === rel.fromTable
                  || hoveredTable === rel.toTable
                const dimmed = Boolean((hoveredEdge || hoveredTable) && !highlighted)
                return (
                  <g
                    key={rel.id}
                    className={`pack-er-edge ${rel.isListMatch ? 'list-match' : ''} ${highlighted ? 'highlighted' : ''} ${dimmed ? 'dimmed' : ''}`}
                    onMouseEnter={() => setHoveredEdge(rel.id)}
                    onMouseLeave={() => setHoveredEdge(undefined)}
                  >
                    <path d={d} markerEnd="url(#er-arrow)" />
                    <g transform={`translate(${labelX}, ${labelY})`}>
                      <rect x={-labelWidth / 2} y="-10" width={labelWidth} height="20" rx="4" />
                      <text textAnchor="middle" dominantBaseline="central">
                        {label}
                      </text>
                    </g>
                  </g>
                )
              })}
            </svg>

            {nodes.map((node) => {
              const { entry } = node
              const ds = entry.connection.dataset
              const hasBlob = ds.schema.some((field) => field.media)
              const indexCount = ds.indices.length
              const basePaths = ds.manifest.base_paths as Record<string, unknown> | undefined
              const baseCount = Object.keys(basePaths ?? {}).length
              const isActive = entry.id === activeId
              const isHighlighted = hoveredTable === entry.name
                || relations.some(
                  (rel) => hoveredEdge === rel.id && (rel.fromTable === entry.name || rel.toTable === entry.name),
                )
              return (
                <article
                  key={entry.id}
                  className={`pack-er-node ${isActive ? 'active' : ''} ${isHighlighted ? 'highlighted' : ''}`}
                  style={{ left: node.x, top: node.y, width: node.width }}
                  onMouseEnter={() => setHoveredTable(entry.name)}
                  onMouseLeave={() => setHoveredTable(undefined)}
                >
                  <header className="pack-er-node-head">
                    <div className="pack-er-node-title">
                      <Database size={14} />
                      <code>{entry.name}</code>
                      <span className="pack-er-ver">v{ds.version}</span>
                    </div>
                    <button
                      type="button"
                      className="pack-er-open"
                      onClick={() => onSelectDataset(entry.id)}
                    >
                      Inspect <ArrowRight size={12} />
                    </button>
                  </header>
                  <div className="pack-er-node-badges">
                    <span>{ds.rows.toLocaleString()} rows</span>
                    <span>{ds.fragments.length} {ds.fragments.length === 1 ? 'frag' : 'frags'}</span>
                    {indexCount > 0 && (
                      <span className="badge-index" title={ds.indices.map((i) => `${i.name} (${i.index_type ?? 'index'})`).join(', ')}>
                        <ListTree size={11} />{indexCount} {indexCount === 1 ? 'index' : 'indices'}
                      </span>
                    )}
                    {hasBlob && <span className="badge-blob"><FileImage size={11} />Blob V2</span>}
                    {baseCount > 0 && <span className="badge-shallow"><Layers size={11} />{baseCount} bases</span>}
                  </div>
                  <ul className="pack-er-cols">
                    {node.visibleCols.map((col) => {
                      const colIndices = node.indicesByCol.get(col.name) ?? []
                      return (
                        <li key={col.name}>
                          <span className="pack-er-col-name">
                            {colIndices.map((idx) => (
                              <span
                                key={idx.name}
                                className="col-pill idx"
                                title={`Lance index "${idx.name}" (${idx.index_type ?? 'index'})`}
                              >
                                <ListTree size={9} />{shortIndexLabel(idx.index_type)}
                              </span>
                            ))}
                            {col.media && <span className="col-pill blob">BLOB</span>}
                            <code>{col.name}</code>
                          </span>
                          <span className="pack-er-col-type">{shortType(col.data_type, Boolean(col.media))}</span>
                        </li>
                      )
                    })}
                  </ul>
                  {node.hiddenColCount > 0 && (
                    <div className="pack-er-more">+{node.hiddenColCount} more columns</div>
                  )}
                </article>
              )
            })}
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-title">
          <div>
            <span className="eyebrow">Cross-table SQL joins</span>
            <h2>Suggested join links</h2>
          </div>
          <span className="count-badge">{relations.length} detected</span>
        </div>

        {relations.length === 0 ? (
          <div className="empty-state">
            No matching join columns or schema metadata links were found between these datasets.
            All {workspace.length} tables are still registered by alias and ready for cross-table SQL queries.
          </div>
        ) : (
          <div className="pack-rel-list">
            {relations.map((rel) => (
              <div
                key={rel.id}
                className={`pack-rel-row ${hoveredEdge === rel.id ? 'highlighted' : ''}`}
                onMouseEnter={() => setHoveredEdge(rel.id)}
                onMouseLeave={() => setHoveredEdge(undefined)}
              >
                <div className="pack-rel-endpoints">
                  <code>{rel.fromTable}.{rel.fromColumn}</code>
                  <ArrowRight size={14} />
                  <code>{rel.toTable}.{rel.toColumn}</code>
                </div>
                <div className="pack-rel-meta">
                  {rel.isListMatch && <span className="col-pill list">array_has</span>}
                  <span className="pack-rel-source">{rel.source === 'metadata' ? 'schema metadata' : 'matching column'}</span>
                  <button type="button" className="pack-join-btn" onClick={() => runJoin(rel)}>
                    <Play size={12} />Run JOIN SQL
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
