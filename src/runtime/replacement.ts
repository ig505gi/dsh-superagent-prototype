/** Persist the conversation swap and keep delivery receipts scoped to their original remote agent. */
import type { createHostClient } from '@getpaseo/client/node'
import { messageBody, remoteInputId } from './envelope.ts'
import type { Binding, Delivery, RuntimeState } from './state.ts'

export const acceptsTurn = (status: string): boolean => status === 'idle' || status === 'error'
export type AgentSnapshotPayload = Awaited<ReturnType<ReturnType<typeof createHostClient>['createAgent']>>
export const idleForReplacement = (snapshot: AgentSnapshotPayload): boolean =>
  !snapshot.activeTurn && (acceptsTurn(snapshot.status) || snapshot.status === 'closed')
export function changedIdentity(binding: Binding, snapshot: AgentSnapshotPayload): Binding['identityError'] {
  if (snapshot.provider !== binding.provider) return 'provider-changed'
  if (binding.nativeSessionId && snapshot.persistence?.sessionId && binding.nativeSessionId !== snapshot.persistence.sessionId) return 'native-session-changed'
}

/** A newly active or rediscovered original still owns its work, even after a replacement was prepared. */
export function retainOriginal(binding: Binding, latest: AgentSnapshotPayload, wasMissing: boolean): boolean {
  if (latest.id !== binding.agentId || changedIdentity(binding, latest)) throw new Error('The original Paseo conversation identity changed')
  if (latest.activeTurn) return true
  if (latest.archivedAt) return false
  return !idleForReplacement(latest) || wasMissing && latest.status !== 'closed'
}

export function staleWorkerDelivery(binding: Binding, row: Delivery): boolean {
  return binding.role === 'worker' && row.remoteId !== remoteInputId(binding.agentId, row.message.id)
}
/** A managed worker receipt belongs to its remote conversation; legacy history-only records still use the application transcript. */
export function holdsWorkerDelivery(state: RuntimeState, binding: Binding, id: string): boolean | undefined {
  if (binding.role !== 'worker') return
  const row = state.get('delivery', `${binding.id}:${id}`)
  if (!row) return
  return !staleWorkerDelivery(binding, row) && (!!row.consumedAt || !row.removedAt && !!(row.queuedAt || row.acceptedAt))
}

export function queueRetirement(state: RuntimeState, binding: Binding, agentId: string): void {
  state.put('retirement', agentId, { id: agentId, owner: binding.id, serverId: binding.serverId })
}

/** Retire accepted input with the old agent. Only unsent input transfers automatically. */
export function commitReplacement(state: RuntimeState, binding: Binding, next: Binding): void {
  state.atomic(() => {
    state.put('binding', binding.id, next)
    state.delete('replacement', binding.id)
    queueRetirement(state, binding, binding.agentId)
    if (binding.previousAgentId) queueRetirement(state, binding, binding.previousAgentId)
    for (const row of state.list('delivery', binding.id)) {
      if (row.removedAt || row.finishedAt) continue
      if (row.acceptedAt || row.consumedAt) state.put('delivery', row.id, { ...row, removedAt: new Date().toISOString(),
        error: row.consumedAt ? undefined : 'The archived Paseo conversation did not confirm this input' })
      else state.put('delivery', row.id, { ...row, remoteId: remoteInputId(next.agentId, row.message.id), body: messageBody(row.message), attempt: undefined,
        nativeMessageId: undefined, priorBodyDigests: undefined, imageFallback: undefined, omittedImageIds: undefined, error: undefined,
        queueEpoch: 0, promptRevision: undefined, contextRevision: undefined, noticeIds: undefined })
    }
  })
}
