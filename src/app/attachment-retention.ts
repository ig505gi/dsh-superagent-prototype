/** Reference-safe, opt-in retirement of old application-owned image files. */
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, renameSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { isAttachmentId, type Trigger } from '../core/index.ts'
import { realpathWithinSync } from '../infra/paths.ts'
import type { RuntimeState } from '../runtime/state.ts'
import type { Store } from './store.ts'
import type { EffectPayloads } from './effects.ts'
import { activeDeploy, KV } from '../kv.ts'

export const ATTACHMENT_RETENTION_MS = 30 * 24 * 60 * 60_000

/** A read-only snapshot of references that must survive retention, including the queues between the two ledgers. */
export function activeAttachmentIds(store: Store, runtime: RuntimeState, since: string): ReadonlySet<string> {
  const ids = new Set<string>()
  const add = (id: unknown) => { if (isAttachmentId(id)) ids.add(id) }
  const images = (value: unknown) => {
    if (Array.isArray(value)) for (const ref of value) if (ref && typeof ref === 'object' && 'id' in ref) add(ref.id)
  }
  // Text projections also retain on-demand read paths for images outside the native delivery quota.
  const reads = (text: string) => {
    for (const match of text.matchAll(/(?:trigger\/[^/\s"'\\]+\/image|ticket\/[^/\s"'\\]+\/attachment)\/([a-f0-9-]+)(?![a-zA-Z0-9_-])/g)) add(match[1])
  }
  const trigger = (item: Trigger) => {
    images(item.meta.images)
    const quote = item.meta.replyTo
    if (quote && typeof quote === 'object' && 'images' in quote) images(quote.images)
    reads(JSON.stringify(item.meta.context ?? []))
  }
  // An ended ticket with undelivered inputs may still be waiting to resume.
  const live = new Map([...store.tickets.open(), ...store.tickets.active()].map(ticket => [ticket.id, ticket]))
  const triggerIds = new Set<string>()
  for (const ticket of live.values()) {
    // Retention is deliberately conservative even when old reference metadata is incomplete.
    for (const assignment of ticket.assignments) {
      images(assignment.attachments)
      images(assignment.report?.attachments)
      add(assignment.report?.afterAttachment?.id)
    }
    triggerIds.add(ticket.origin.triggerId)
    for (const id of ticket.origin.triggerIds) triggerIds.add(id)
    for (const input of ticket.inputs) if (input.kind === 'trigger' || input.kind === 'resumed') triggerIds.add(input.triggerId)
    if (ticket.attention?.triggerId) triggerIds.add(ticket.attention.triggerId)
    for (const id of ticket.answers ?? []) triggerIds.add(id)
  }
  for (const thread of store.threads.active()) {
    for (const id of thread.pending) triggerIds.add(id)
    for (const id of thread.evaluating?.triggerIds ?? []) triggerIds.add(id)
  }
  for (const id of triggerIds) {
    const found = store.triggers.get(id)
    if (found) trigger(found)
  }
  // Keep earlier context on threads still subscribed to by an open ticket as well as recent triggers.
  const rows = store.db.prepare(`SELECT value FROM trigger WHERE at >= ? OR id IN (
    SELECT tt.id FROM trigger_thread tt JOIN thread th ON th.key = tt.thread
      JOIN json_each(th.value, '$.subscriptions') s JOIN ticket ti ON ti.id = s.value WHERE ti.open = 1
  )`).iterate(since)
  for (const row of rows) trigger(JSON.parse(String(row.value)) as Trigger)
  for (const receipt of store.receipts.waiting()) images(receipt.attachments)
  for (const key of store.keys(KV.gitlab.pendingDeploy)) {
    const pending = store.get(key)
    if (pending && activeDeploy(pending)) add(pending.afterAttachment?.id)
  }
  for (const row of store.db.prepare("SELECT value FROM effect WHERE kind = 'relay'").iterate()) {
    const relay = JSON.parse(String(row.value)) as EffectPayloads['relay']
    images(relay.images); reads(relay.text)
  }
  for (const delivery of runtime.list('delivery')) if (!delivery.consumedAt && !delivery.removedAt) {
    for (const block of delivery.message.content) {
      if (block.type === 'image') add(block.attachment.id)
      else if (block.type === 'text') reads(block.text)
    }
  }
  return ids
}

/**
 * Move only unreferenced, expired regular files into the state directory's recovery archive.
 * Call explicitly under the state directory lease with no in-flight readers or other writers (e.g. offline maintenance).
 * The synchronous snapshot and moves leave no async gap for this process to create a reference.
 */
export function retireUnusedAttachments(stateDir: string, store: Store, runtime: RuntimeState,
  { now = Date.now(), retentionMs = ATTACHMENT_RETENTION_MS }: { now?: number; retentionMs?: number } = {}): string[] {
  if (!isAbsolute(stateDir)) throw new Error('Attachment state directory must be absolute')
  if (!Number.isFinite(retentionMs) || retentionMs < 0) throw new Error('Invalid attachment retention period')
  const cutoff = now - retentionMs, since = new Date(cutoff).toISOString()
  const directory = join(stateDir, 'attachments'), archive = join(stateDir, 'retired-attachments')
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return []
  const active = new Set(activeAttachmentIds(store, runtime, since)), retired: string[] = []
  // Preserve an in-store target if an older or manually restored reference is an internal symlink.
  for (const id of [...active]) {
    try { active.add(basename(realpathWithinSync(directory, id))) } catch { /* Missing or outside-storage references stay untouched. */ }
  }
  for (const id of readdirSync(directory)) {
    if (!isAttachmentId(id) || active.has(id)) continue
    const file = join(directory, id), info = lstatSync(file, { throwIfNoEntry: false })
    if (!info?.isFile() || info.mtimeMs >= cutoff) continue
    mkdirSync(archive, { recursive: true, mode: 0o700 })
    if (!lstatSync(archive).isDirectory()) throw new Error('Invalid attachment retirement directory')
    renameSync(file, join(archive, `${id}-${randomUUID()}`))
    retired.push(id)
  }
  return retired
}
