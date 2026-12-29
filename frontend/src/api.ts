import { useEffect, useState } from 'react'
import type { ConnectedDataset, ResolveResponse, WorkspaceTableRef } from './types'

export const connectedUrl = (path: string, connectionId: string) => {
  const separator = path.includes('?') ? '&' : '?'
  return `${path}${separator}connection_id=${encodeURIComponent(connectionId)}`
}

export class HttpError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

export async function requireOk(response: Response) {
  if (response.ok) return response
  const body = await response.json().catch(() => ({ error: response.statusText }))
  if (response.status === 410) {
    window.dispatchEvent(new Event('lance-connection-expired'))
  }
  throw new HttpError(body.error ?? response.statusText, response.status)
}

export const errorMessage = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
export const isAbortError = (reason: unknown) => reason instanceof DOMException && reason.name === 'AbortError'

export async function requestJson<T>(input: RequestInfo | URL, init?: RequestInit) {
  const response = await fetch(input, init)
  await requireOk(response)
  return response.json() as Promise<T>
}

export const postJson = <T,>(url: string, body: unknown, signal?: AbortSignal) => (
  requestJson<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
)

export const resolveDatasets = (uris: string[], signal?: AbortSignal) => (
  postJson<ResolveResponse>('/api/dataset/resolve', { uris }, signal)
)

export const connectReference = (
  discoveryId: string,
  reference: string,
  signal?: AbortSignal,
  workspaceTables?: WorkspaceTableRef[],
) => postJson<ConnectedDataset>('/api/dataset/connect', {
  discovery_id: discoveryId,
  reference,
  ...(workspaceTables && workspaceTables.length > 0 ? { workspace_tables: workspaceTables } : {}),
}, signal)

export const attachWorkspaceTable = (
  connectionId: string,
  name: string,
  sourceConnectionId: string,
) => postJson<unknown>(connectedUrl('/api/sql/tables', connectionId), {
  name,
  source_connection_id: sourceConnectionId,
})

export const detachWorkspaceTable = async (
  connectionId: string,
  name: string,
) => {
  await requireOk(await fetch(
    connectedUrl(`/api/sql/tables/${encodeURIComponent(name)}`, connectionId),
    { method: 'DELETE' },
  ))
}

export function useJsonResource<T>(url: string) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setData(undefined)
    setError('')
    requestJson<T>(url, { signal: controller.signal })
      .then(setData)
      .catch((reason: unknown) => {
        if (!isAbortError(reason)) setError(errorMessage(reason))
      })
    return () => controller.abort()
  }, [url])
  return { data, error }
}
