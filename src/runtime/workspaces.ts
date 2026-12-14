/** Confirm workspace placement and make creation retries durable across daemon reconnects. */
import type { createHostClient } from '@getpaseo/client/node'
import { resolve } from 'node:path'
import type { Binding, RuntimeState } from './state.ts'

type WorkspaceClient = Pick<ReturnType<typeof createHostClient>, 'fetchWorkspaces' | 'createWorkspace' | 'listProjects'>
const expiredWorkspaceReceipt = 'Previously created workspace no longer exists'

/** Verifies project placement and persists each workspace reservation before an agent can use it. */
export class ProjectWorkspaces {
  constructor(private readonly client: WorkspaceClient, private readonly state: RuntimeState) {}
  async hasProject(projectId: string): Promise<boolean> {
    return (await this.client.listProjects()).projects.some(project => project.projectId === projectId)
  }
  async active(binding: Binding): Promise<boolean> {
    const { projectId } = binding
    if (!binding.workspaceId) return false
    let cursor: string | undefined
    do {
      const page = await this.client.fetchWorkspaces({ filter: { projectId, query: binding.workspaceId }, page: { limit: 200, cursor } })
      const workspace = page.entries.find(entry => entry.id === binding.workspaceId)
      if (workspace) return (!projectId || workspace.projectId === projectId) && !workspace.archivingAt && resolve(workspace.workspaceDirectory) === resolve(binding.cwd)
      if (!page.pageInfo.hasMore) return false
      if (!page.pageInfo.nextCursor || page.pageInfo.nextCursor === cursor) throw new Error('Paseo workspace directory cursor did not advance')
      cursor = page.pageInfo.nextCursor
    } while (cursor)
    return false
  }
  async prepare(binding: Binding, kind: 'binding' | 'replacement', projectId: string, renew: (expired: Binding) => Binding): Promise<Binding> {
    const current = () => {
      const saved = this.state.get(kind, binding.id)
      if (!saved || saved.agentId !== binding.agentId || saved.closed) throw new Error('Paseo session reservation changed during workspace creation')
      return saved
    }
    const matches = binding.projectId === projectId && !!binding.workspaceId
    if (matches && await this.active(binding)) return current()
    binding = current()
    if (matches || binding.contextRevision) {
      // An expired workspace receipt or an earlier agent creation intent cannot be reused with a different placement.
      binding = renew(binding)
    }
    for (let retried = false; ; retried = true) {
      const attempt = binding.workspaceCreationAttempt ?? 0
      const result = await this.client.createWorkspace({ source: { kind: 'directory', path: binding.cwd, projectId },
        idempotencyKey: attempt ? `superagent:workspace-retry:${binding.agentId}:${projectId}:${attempt}` : `superagent:workspace:${binding.agentId}:${projectId}` }).catch((error: unknown) => {
        if (error instanceof Error && error.message === expiredWorkspaceReceipt) return undefined
        throw error
      })
      if (result && (result.workspace || result.error !== expiredWorkspaceReceipt)) {
        if (result.error || !result.workspace?.id) throw new Error(result.error ?? 'Paseo could not create a workspace in the configured project')
        if (result.workspace.projectId !== projectId || resolve(result.workspace.workspaceDirectory) !== resolve(binding.cwd)) {
          throw new Error('Paseo returned a workspace outside the configured project or directory')
        }
        // A retained creation receipt can still describe a workspace archived since the original request.
        const workspaceId = result.workspace.id
        if (await this.active({ ...current(), workspaceId, projectId })) {
          binding = { ...current(), workspaceId, projectId }
          this.state.put(kind, binding.id, binding)
          return binding
        }
      }
      // The completed receipt's resource is gone. Commit a fresh key before another remote request.
      binding = { ...current(), workspaceCreationAttempt: attempt + 1 }
      this.state.put(kind, binding.id, binding)
      if (retried) throw new Error(expiredWorkspaceReceipt)
    }
  }
}
