export type SchemaField = {
  name: string
  data_type: string
  nullable: boolean
  media: boolean
  metadata: Record<string, string>
}

export type Deletion = {
  path: string
  file_type: string
  read_version: number
  id: number
  count: number
  offsets: number[]
  offsets_truncated: boolean
}

export type Fragment = {
  id: number
  physical_rows: number | null
  visible_rows: number | null
  files: {
    path: string
    fields: number[]
    column_indices: number[]
    format: string
    size_bytes: number | null
    base_id: number | null
  }[]
  deletion: Deletion | null
}

export type DatasetInfo = {
  uri: string
  reference: string
  version: number
  branch: string
  rows: number
  schema: SchemaField[]
  indices: {
    name: string
    index_type: string
    type_url: string
    fields: string[]
    rows_indexed: number
    segment_count: number
    total_size_bytes: number | null
    details: unknown | null
  }[]
  manifest: Record<string, unknown>
  fragments: Fragment[]
}

export type ConnectedDataset = {
  connection_id: string
  dataset: DatasetInfo
}

export type ReferenceCatalog = {
  discovery_id: string
  uri: string
  branches: {
    name: string
    parent_branch: string | null
    parent_version: number | null
    versions: {
      version: number
      total_rows: number | null
      tags: string[]
    }[]
  }[]
  tags?: {
    name: string
    branch: string
    version: number
  }[]
}

export type ResolvedDatasetEntry = {
  name: string
  uri: string
  catalog: ReferenceCatalog
}

export type ResolveResponse = {
  datasets: ResolvedDatasetEntry[]
  expanded_folders: string[]
}

export type WorkspaceTableRef = {
  name: string
  discovery_id?: string
  reference?: string
  source_connection_id?: string
}

export type WorkspaceDataset = {
  id: string
  name: string
  catalog?: ReferenceCatalog
  connection: ConnectedDataset
}

export type FileEntry = {
  path: string
  size: number
  kind: 'manifest' | 'data' | 'deletion' | 'index' | 'transaction' | 'file'
  modified: string
}

export type FilesPage = {
  entries: FileEntry[]
  next_offset: number | null
}

export type RowsResponse = {
  offset: number
  limit: number
  total: number
  columns: string[]
  media_columns: { name: string; source_field_id: number }[]
  rows: RowView[]
}

export type RowView = {
  values: Record<string, unknown>
  media: Record<string, number[][]>
}

export type TableData = Pick<RowsResponse, 'columns' | 'media_columns' | 'rows'>

export type SqlCursorResponse = {
  cursor_id: string
  columns: string[]
  media_columns: RowsResponse['media_columns']
}

export type SqlPageResponse = {
  sequence: number
  rows: RowView[]
  done: boolean
  truncated: boolean
}

export type TransactionInfo = {
  path: string
  read_version: number
  uuid: string
  tag: string | null
  properties: Record<string, string>
  operation_type: string
  operation: Record<string, unknown>
}

export type Selection =
  | { type: 'overview' }
  | { type: 'sql' }
  | { type: 'relations' }
  | { type: 'file'; file: FileEntry }
