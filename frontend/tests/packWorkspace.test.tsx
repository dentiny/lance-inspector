import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import {
  buildJoinSql,
  formatRelationLabel,
  inferPackRelations,
} from '../src/packRelations'
import type { DatasetInfo } from '../src/types'

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
})
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  IS_REACT_ACT_ENVIRONMENT: true,
})

function fakeDataset(
  uri: string,
  schema: DatasetInfo['schema'],
  rows = 10,
  indices: DatasetInfo['indices'] = [],
): DatasetInfo {
  return {
    uri,
    reference: 'main',
    version: 1,
    branch: 'main',
    rows,
    schema,
    indices,
    fragments: [{ id: 0, physical_rows: rows, visible_rows: rows, files: [], deletion: null }],
    manifest: { config: {}, table_metadata: {}, base_paths: {}, timestamp_nanos: '0' },
  }
}

test('infers join links from matching columns and schema metadata and builds Blob-safe JOIN SQL', () => {
  const lineage = fakeDataset('memory://pack/pretrain_lineage.lance', [
    { name: 'part_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
    { name: 'source_name', data_type: 'Utf8', nullable: true, media: false, metadata: {} },
  ])
  const media = fakeDataset('memory://pack/multimodal_media.lance', [
    { name: 'media_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
    { name: 'part_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
    { name: 'mime_type', data_type: 'Utf8', nullable: true, media: false, metadata: {} },
    {
      name: 'payload',
      data_type: 'LargeBinary',
      nullable: true,
      media: true,
      metadata: { 'lance-encoding:blob': 'true' },
    },
  ])
  const slices = fakeDataset('memory://pack/sample_slices', [
    { name: 'canonical_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
    { name: 'part_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
    { name: 'media_ids', data_type: 'List(Utf8)', nullable: true, media: false, metadata: {} },
    { name: 'prompt', data_type: 'Utf8', nullable: true, media: false, metadata: {} },
  ])
  const scores = fakeDataset('memory://pack/annotations_and_scores.lance', [
    { name: 'annotation_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
    { name: 'item_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
    {
      name: 'slice_ref',
      data_type: 'Utf8',
      nullable: true,
      media: false,
      metadata: { 'hark:fk': 'sample_slices.canonical_id' },
    },
    { name: 'score', data_type: 'Float32', nullable: true, media: false, metadata: {} },
  ])

  const tables = [
    { name: 'pretrain_lineage', dataset: lineage },
    { name: 'multimodal_media', dataset: media },
    { name: 'sample_slices', dataset: slices },
    { name: 'annotations_and_scores', dataset: scores },
  ]
  const relations = inferPackRelations(tables)

  const byKey = new Map(relations.map((rel) => [`${rel.fromTable}.${rel.fromColumn}->${rel.toTable}.${rel.toColumn}`, rel]))
  assert.equal(byKey.get('sample_slices.part_id->pretrain_lineage.part_id')?.source, 'column_match')
  assert.equal(byKey.get('multimodal_media.part_id->pretrain_lineage.part_id')?.source, 'column_match')
  assert.equal(byKey.get('sample_slices.media_ids->multimodal_media.media_id')?.isListMatch, true)
  assert.equal(byKey.get('annotations_and_scores.item_id->multimodal_media.media_id')?.source, 'column_match')
  assert.equal(byKey.get('annotations_and_scores.slice_ref->sample_slices.canonical_id')?.source, 'metadata')

  assert.equal(formatRelationLabel(byKey.get('sample_slices.part_id->pretrain_lineage.part_id')!), 'part_id')
  assert.equal(
    formatRelationLabel(byKey.get('sample_slices.media_ids->multimodal_media.media_id')!),
    'media_ids[] → media_id',
  )

  const listRel = byKey.get('sample_slices.media_ids->multimodal_media.media_id')!
  const sql = buildJoinSql(tables[2], tables[1], listRel)
  assert.match(sql, /FROM sample_slices a/)
  assert.match(sql, /JOIN multimodal_media b/)
  assert.match(sql, /array_has\(a\.media_ids, b\.media_id\)/)
  assert.match(sql, /AS multimodal_media_part_id/)
  assert.ok(!sql.includes('payload'), 'Blob columns must be omitted from named-table JOIN SQL')
})

test('opens a pack folder, shows real Lance index badges without PK/FK labels, and runs JOIN SQL', async () => {
  const { createRoot } = await import('react-dom/client')
  const { default: App } = await import('../src/App')
  const previousFetch = globalThis.fetch

  const lineageDs = fakeDataset(
    '/data/pack/pretrain_lineage.lance',
    [
      { name: 'part_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
      { name: 'source_name', data_type: 'Utf8', nullable: true, media: false, metadata: {} },
    ],
    3,
    [
      {
        name: 'part_id_idx',
        fields: ['part_id'],
        index_type: 'BTREE',
        type_url: '/lance.table.BTreeIndexDetails',
        rows_indexed: 3,
        segment_count: 1,
        total_size_bytes: 512,
        details: null,
      },
    ],
  )
  const slicesDs = fakeDataset(
    '/data/pack/sample_slices',
    [
      { name: 'canonical_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
      { name: 'part_id', data_type: 'Utf8', nullable: false, media: false, metadata: {} },
      { name: 'prompt', data_type: 'Utf8', nullable: true, media: false, metadata: {} },
    ],
    12,
    [
      {
        name: 'canonical_id_idx',
        fields: ['canonical_id'],
        index_type: 'BTREE',
        type_url: '/lance.table.BTreeIndexDetails',
        rows_indexed: 12,
        segment_count: 1,
        total_size_bytes: 1024,
        details: null,
      },
    ],
  )

  const connectBodies: Array<{ discovery_id: string; workspace_tables?: Array<{ name: string }> }> = []
  const executedSql: string[] = []

  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url === '/api/dataset/resolve') {
      const body = JSON.parse(String(init!.body)) as { uris: string[] }
      assert.deepEqual(body.uris, ['/data/pack'])
      return Response.json({
        expanded_folders: ['/data/pack'],
        datasets: [
          {
            name: 'sample_slices',
            uri: '/data/pack/sample_slices',
            catalog: {
              discovery_id: 'disc-slices',
              uri: '/data/pack/sample_slices',
              branches: [{ name: 'main', parent_branch: null, parent_version: null, versions: [] }],
              tags: [],
            },
          },
          {
            name: 'pretrain_lineage',
            uri: '/data/pack/pretrain_lineage.lance',
            catalog: {
              discovery_id: 'disc-lineage',
              uri: '/data/pack/pretrain_lineage.lance',
              branches: [{ name: 'main', parent_branch: null, parent_version: null, versions: [] }],
              tags: [],
            },
          },
        ],
      })
    }
    if (url === '/api/dataset/connect') {
      const body = JSON.parse(String(init!.body)) as {
        discovery_id: string
        workspace_tables?: Array<{ name: string }>
      }
      connectBodies.push(body)
      if (body.discovery_id === 'disc-slices') {
        return Response.json({ connection_id: 'conn-slices', dataset: slicesDs })
      }
      return Response.json({ connection_id: 'conn-lineage', dataset: lineageDs })
    }
    if (url.startsWith('/api/sql/tables?')) {
      return Response.json([
        { name: 'pretrain_lineage', uri: lineageDs.uri, validated_version: 1, columns: ['part_id', 'source_name'] },
        { name: 'sample_slices', uri: slicesDs.uri, validated_version: 1, columns: ['canonical_id', 'part_id', 'prompt'] },
      ])
    }
    if (url.startsWith('/api/sql/start?')) {
      const body = JSON.parse(String(init!.body)) as { sql: string }
      executedSql.push(body.sql)
      return Response.json({
        cursor_id: 'cursor-1',
        columns: ['part_id', 'source_name'],
        media_columns: [],
      })
    }
    if (url.startsWith('/api/sql/cursor-1/page?')) {
      return Response.json({
        sequence: 0,
        rows: [{ values: { part_id: 'p1', source_name: 'web' }, media: {} }],
        done: true,
        truncated: false,
      })
    }
    if (url.includes('/cancel?')) return new Response(null, { status: 204 })
    if (url.startsWith('/api/files?')) return Response.json({ entries: [], next_offset: null })
    throw new Error(`Unexpected request: ${url}`)
  }

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<App />))
    const input = container.querySelector<HTMLInputElement>('#dataset-location')!
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(input, '/data/pack')
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.form!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
    })

    assert.match(container.textContent ?? '', /Expanded folder/)
    assert.match(container.textContent ?? '', /Open 2 datasets/)

    const openBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open 2 datasets'),
    )!
    await act(async () => openBtn.click())

    assert.equal(connectBodies.length, 2)
    assert.deepEqual(
      connectBodies[0].workspace_tables?.map((t) => t.name).sort(),
      ['pretrain_lineage', 'sample_slices'],
    )

    const tabs = container.querySelectorAll('[role="tab"]')
    assert.equal(tabs.length, 2)
    const relationsBtn = container.querySelector<HTMLButtonElement>('.workspace-relations-btn')!
    await act(async () => relationsBtn.click())

    assert.match(container.textContent ?? '', /Pack relations/)
    assert.match(container.textContent ?? '', /BTREE/)
    assert.equal(container.querySelectorAll('.col-pill.idx').length, 2)
    assert.ok(!container.textContent?.includes('PK'), 'Should not display inferred PK pills')
    assert.ok(!container.textContent?.includes('FK'), 'Should not display inferred FK pills')

    const runJoinBtn = container.querySelector<HTMLButtonElement>('.pack-join-btn')!
    await act(async () => runJoinBtn.click())
    assert.ok(
      executedSql.some((stmt) => stmt.includes('JOIN pretrain_lineage')),
      `Expected JOIN SQL to run, got: ${JSON.stringify(executedSql)}`,
    )
  } finally {
    await act(async () => root.unmount())
    container.remove()
    globalThis.fetch = previousFetch
  }
})
