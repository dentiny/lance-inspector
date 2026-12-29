import type { DatasetInfo, SchemaField } from './types'

export type PackRelation = {
  id: string
  fromTable: string
  fromColumn: string
  toTable: string
  toColumn: string
  isListMatch: boolean
  source: 'metadata' | 'column_match'
}

export type PackTableSummary = {
  name: string
  dataset: DatasetInfo
}

const isListType = (dataType: string) => (
  /^(?:Large|FixedSize)?List\b/i.test(dataType.trim())
)

const isBlobField = (field: SchemaField) => (
  field.metadata?.['lance-encoding:blob'] === 'true'
  || field.metadata?.['lance:blob'] === 'true'
  || field.data_type.toLowerCase().includes('blob')
)

const singularize = (name: string) => {
  if (name.endsWith('ies') && name.length > 4) return `${name.slice(0, -3)}y`
  if (name.endsWith('s') && !name.endsWith('ss') && name.length > 3) return name.slice(0, -1)
  return name
}

const isSidecarTable = (name: string) => (
  /(?:_scores?|_quality|_annotations?|_metrics?|_evals?)$/.test(name)
)

const isMetadataTable = (name: string) => (
  /(?:lineage|catalog|manifest|registry)$/.test(name)
)

function findField(dataset: DatasetInfo, name: string): SchemaField | undefined {
  return dataset.schema.find((field) => field.name === name)
}

/**
 * Short factual label for a graph edge (the join column(s), without asserting PK/FK constraints).
 */
export function formatRelationLabel(rel: PackRelation): string {
  if (rel.fromColumn === rel.toColumn) return rel.fromColumn
  return rel.isListMatch
    ? `${rel.fromColumn}[] → ${rel.toColumn}`
    : `${rel.fromColumn} → ${rel.toColumn}`
}

/**
 * Discover cross-table join links from explicit Arrow field metadata (`hark:fk`, `foreign_key`,
 * `references`) and matching identifier columns across datasets in the workspace.
 */
export function inferPackRelations(tables: PackTableSummary[]): PackRelation[] {
  const byName = new Map(tables.map((table) => [table.name, table]))
  const seen = new Set<string>()
  const relations: PackRelation[] = []

  const push = (rel: Omit<PackRelation, 'id'>) => {
    if (rel.fromTable === rel.toTable) return
    const forwardId = `${rel.fromTable}.${rel.fromColumn}->${rel.toTable}.${rel.toColumn}`
    const reverseId = `${rel.toTable}.${rel.toColumn}->${rel.fromTable}.${rel.fromColumn}`
    if (seen.has(forwardId) || seen.has(reverseId)) return
    seen.add(forwardId)
    relations.push({ id: forwardId, ...rel })
  }

  // 1. Explicit schema metadata links (`hark:fk`, `foreign_key`, `references`: "target_table.target_col")
  for (const table of tables) {
    for (const field of table.dataset.schema) {
      const rawRef = field.metadata['hark:fk'] ?? field.metadata.foreign_key ?? field.metadata.references
      if (!rawRef) continue
      const [targetTable, targetCol] = rawRef.split('.')
      if (!targetTable || !targetCol) continue
      const target = byName.get(targetTable)
      if (!target || !findField(target.dataset, targetCol)) continue
      const listMatch = isListType(field.data_type) || field.metadata['hark:fk_kind'] === 'list'
      push({
        fromTable: table.name,
        fromColumn: field.name,
        toTable: target.name,
        toColumn: targetCol,
        isListMatch: listMatch,
        source: 'metadata',
      })
    }
  }

  // Identify canonical hub tables if present in this pack.
  const lineageHub = tables.find(
    (table) => (table.name.includes('lineage') || isMetadataTable(table.name)) && findField(table.dataset, 'part_id'),
  )
  const mediaHub = tables.find(
    (table) => findField(table.dataset, 'media_id') && (
      table.name.includes('media') || table.dataset.schema.some((field) => field.media)
    ),
  )

  // 2. Matching identifier columns across workspace tables.
  for (const table of tables) {
    for (const field of table.dataset.schema) {
      const listMatch = isListType(field.data_type)

      // part_id -> lineage/catalog table's part_id
      if (field.name === 'part_id' && lineageHub && lineageHub.name !== table.name) {
        push({
          fromTable: table.name,
          fromColumn: 'part_id',
          toTable: lineageHub.name,
          toColumn: 'part_id',
          isListMatch: false,
          source: 'column_match',
        })
        continue
      }

      // media_ids / frame_media_ids / media_id / audio_media_id -> media table's media_id
      if (
        mediaHub
        && mediaHub.name !== table.name
        && (
          field.name === 'media_ids'
          || field.name === 'frame_media_ids'
          || field.name === 'media_id'
          || field.name === 'audio_media_id'
        )
      ) {
        push({
          fromTable: table.name,
          fromColumn: field.name,
          toTable: mediaHub.name,
          toColumn: 'media_id',
          isListMatch: listMatch,
          source: 'column_match',
        })
        continue
      }

      // Polymorphic item_id (e.g. annotations_and_scores.item_id -> multimodal_media.media_id / video_slices.slice_id)
      if (field.name === 'item_id' && !listMatch) {
        if (mediaHub && mediaHub.name !== table.name) {
          push({
            fromTable: table.name,
            fromColumn: 'item_id',
            toTable: mediaHub.name,
            toColumn: 'media_id',
            isListMatch: false,
            source: 'column_match',
          })
        }
        const videoSlices = tables.find(
          (candidate) => candidate.name !== table.name && candidate.name.includes('video') && findField(candidate.dataset, 'slice_id'),
        )
        if (videoSlices) {
          push({
            fromTable: table.name,
            fromColumn: 'item_id',
            toTable: videoSlices.name,
            toColumn: 'slice_id',
            isListMatch: false,
            source: 'column_match',
          })
        }
        continue
      }

      // Generic <target>_id / <target>_ids -> <target>.<target>_id or <target>.id
      if (field.name.endsWith('_id') || field.name.endsWith('_ids')) {
        const stem = field.name.replace(/_ids?$/, '')
        for (const target of tables) {
          if (target.name === table.name) continue
          const targetStem = singularize(target.name)
          if (stem !== target.name && stem !== targetStem) continue
          const targetCol = findField(target.dataset, `${stem}_id`)
            ? `${stem}_id`
            : findField(target.dataset, 'id')
              ? 'id'
              : undefined
          if (targetCol) {
            push({
              fromTable: table.name,
              fromColumn: field.name,
              toTable: target.name,
              toColumn: targetCol,
              isListMatch: listMatch,
              source: 'column_match',
            })
          }
        }
      }
    }
  }

  // 3. Shared identity columns between sidecar & main tables.
  const sharedKeys = ['canonical_id', 'trajectory_id', 'slice_id', 'recording_id', 'doc_id', 'task_id']
  for (const key of sharedKeys) {
    const holders = tables.filter((table) => {
      const fld = findField(table.dataset, key)
      return fld != null && !isListType(fld.data_type)
    })
    if (holders.length < 2) continue
    const primary = holders.find((table) => !isSidecarTable(table.name)) ?? holders[0]
    for (const holder of holders) {
      if (holder.name === primary.name) continue
      if (key === 'canonical_id' && !isSidecarTable(holder.name) && !isSidecarTable(primary.name)) {
        continue
      }
      push({
        fromTable: holder.name,
        fromColumn: key,
        toTable: primary.name,
        toColumn: key,
        isListMatch: false,
        source: 'column_match',
      })
    }
  }

  return relations
}

function quoteIdent(name: string) {
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`
}

/**
 * Build a read-only DataFusion JOIN query for two workspace tables that avoids
 * duplicate output column names and omits Blob columns (which named-table SQL disallows).
 */
export function buildJoinSql(
  activeTable: PackTableSummary,
  otherTable: PackTableSummary,
  relation: PackRelation,
): string {
  const activeIsFrom = relation.fromTable === activeTable.name
  const leftFields = activeTable.dataset.schema.filter((field) => !field.media && !isBlobField(field))
  const rightFields = otherTable.dataset.schema.filter((field) => !field.media && !isBlobField(field))

  const pickCols = (fields: SchemaField[], priority: string, limit: number) => {
    const picked: SchemaField[] = []
    const first = fields.find((field) => field.name === priority)
    if (first) picked.push(first)
    for (const field of fields) {
      if (picked.length >= limit) break
      if (field.name !== priority) picked.push(field)
    }
    return picked
  }

  const leftKey = activeIsFrom ? relation.fromColumn : relation.toColumn
  const rightKey = activeIsFrom ? relation.toColumn : relation.fromColumn
  const leftPicked = pickCols(leftFields, leftKey, 4)
  const rightPicked = pickCols(rightFields, rightKey, 4)

  const usedOutNames = new Set<string>()
  const projections: string[] = []
  for (const field of leftPicked) {
    usedOutNames.add(field.name)
    projections.push(`a.${quoteIdent(field.name)}`)
  }
  for (const field of rightPicked) {
    const outName = usedOutNames.has(field.name) ? `${otherTable.name}_${field.name}` : field.name
    usedOutNames.add(outName)
    projections.push(
      outName === field.name
        ? `b.${quoteIdent(field.name)}`
        : `b.${quoteIdent(field.name)} AS ${quoteIdent(outName)}`,
    )
  }

  const selectClause = projections.length > 0 ? projections.join(', ') : 'COUNT(*) AS matched_rows'
  const joinCond = relation.isListMatch
    ? (activeIsFrom
      ? `array_has(a.${quoteIdent(leftKey)}, b.${quoteIdent(rightKey)})`
      : `array_has(b.${quoteIdent(rightKey)}, a.${quoteIdent(leftKey)})`)
    : `a.${quoteIdent(leftKey)} = b.${quoteIdent(rightKey)}`

  return `SELECT ${selectClause}\nFROM ${quoteIdent(activeTable.name)} a\nJOIN ${quoteIdent(otherTable.name)} b\n  ON ${joinCond}\nLIMIT 20`
}
