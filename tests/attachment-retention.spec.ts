import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { activeAttachmentIds, ATTACHMENT_RETENTION_MS, retireUnusedAttachments } from '../src/app/attachment-retention.ts'
import { Store } from '../src/app/store.ts'
import type { StoredImageRef, Ticket, Trigger } from '../src/core/index.ts'
import { KV, type PendingDeployState } from '../src/kv.ts'
import { RuntimeState, type Delivery } from '../src/runtime/state.ts'
import { trashSync } from './fixtures/trash.ts'

let root: string, store: Store, ledger: RuntimeState
const now = Date.parse('2026-12-08T00:00:00Z'), day = 24 * 60 * 60_000
const cutoff = now - ATTACHMENT_RETENTION_MS, old = new Date(cutoff - day).toISOString()
const ref = (id: string): StoredImageRef => ({ id, mediaType: 'image/png', bytes: 1, name: 'image.png' })
function file(id: string, mtime = cutoff - day) {
  const path = join(root, 'attachments', id)
  writeFileSync(path, id)
  utimesSync(path, mtime / 1000, mtime / 1000)
  return ref(id)
}
const trigger = (id: string, image: StoredImageRef, at = old): Trigger => ({ id, at, source: 'dingtalk', actor: { source: 'dingtalk', id: 'alice' },
  human: true, text: '', threads: [{ source: 'dingtalk', id }], meta: { images: [image] } })
const ticket = (id: string, image: StoredImageRef, triggerId: string, ended = false): Ticket => ({
  id, title: id, decisionId: '', mandate: { strength: 'explicit', basis: { via: 'listed' }, scope: '', policyVersion: '',
    actor: { source: 'dingtalk', id: 'alice' } },
  origin: { triggerId, triggerIds: [triggerId] }, createdAt: old, updatedAt: old,
  channels: [], assignments: [{ id: id + '-assignment', state: ended ? 'ended' : 'running', createdAt: old,
    report: { state: 'ready', summary: '', at: old, attachments: [image] } }],
  inputs: [], undelivered: [], ...(ended ? { ended: { at: old, by: 'executor', outcome: 'completed' } } : {}),
})
function delivery(id: string, image: StoredImageRef, extra: Partial<Delivery> = {}): Delivery {
  return { id, owner: 'orchestrator', remoteId: id, generation: 1, mode: 'steer', createdAt: old, body: '',
    message: { role: 'user', id, source: { kind: 'dsh-superagent' }, content: [
      { type: 'image', attachment: { id: image.id, mediaType: image.mediaType, name: image.name } },
    ] }, ...extra }
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'attachment-retention-'))
  mkdirSync(join(root, 'attachments'))
  store = new Store(join(root, 'orchestrator.sqlite'))
  ledger = new RuntimeState(join(root, 'paseo.sqlite'))
})
afterEach(() => { ledger.close(); store.close(); trashSync(root) })

it('archives only strictly expired unreferenced files and retains references across both databases and pending effects', () => {
  const report = file('a1'), origin = file('a2'), recent = file('a3'), pending = file('a4'), waiting = file('a5'), relay = file('a6')
  const queued = file('a7'), context = file('a8'), omitted = file('a9'), quoted = file('aa')
  const incomplete = file('ab')
  const internalTarget = file('ac')
  symlinkSync(join(root, 'attachments', internalTarget.id), join(root, 'attachments', 'ad'))
  store.triggers.save(trigger('origin', origin))
  store.tickets.save(ticket('working', report, 'origin'))
  store.triggers.save({ ...trigger('recent', recent, new Date(now - day).toISOString()),
    meta: { images: [recent, { id: incomplete.id }, { id: 'ad' }], replyTo: { images: [quoted] },
      context: [{ images: [`trigger/previous/image/${context.id}`] }] } })
  store.triggers.save(trigger('queued', queued))
  store.threads.save({ key: 'dingtalk:queued', ref: { source: 'dingtalk', id: 'queued' }, createdAt: old, correlated: [],
    pending: ['queued'], subscriptions: [], meta: {} })
  const message = { id: 'pending', channel: { source: 'dingtalk', thread: 'group', address: {} }, kind: 'reply' as const, text: '', attachments: [pending] }
  store.receipts.add(message)
  const queuedDelivery = delivery('waiting', waiting)
  queuedDelivery.message.content.push({ type: 'text', text: JSON.stringify({ attachments: [{ read: `ticket/ended/attachment/${omitted.id}` }] }) })
  ledger.put('delivery', queuedDelivery.id, queuedDelivery)
  store.db.prepare('INSERT INTO effect (kind, key, value, seq, due, since) VALUES (?, ?, ?, ?, ?, ?)')
    .run('relay', 'report', JSON.stringify({ text: 'report', images: [relay] }), 1, now, old)
  const unreferenced = file('b1'), oldTrigger = file('b2'), endedReport = file('b3'), sent = file('b4'), consumed = file('b5'), removed = file('b6')
  store.triggers.save(trigger('old', oldTrigger))
  store.tickets.save(ticket('ended', endedReport, 'old', true))
  store.receipts.settle({ ...message, id: 'sent', attachments: [sent] }, 'sent')
  ledger.put('delivery', 'consumed', delivery('consumed', consumed, { consumedAt: old }))
  ledger.put('delivery', 'removed', delivery('removed', removed, { removedAt: old }))
  const fresh = file('c1', now - day), boundary = file('c2', cutoff)
  writeFileSync(join(root, 'outside'), 'outside')
  symlinkSync(join(root, 'outside'), join(root, 'attachments', 'c3'))
  mkdirSync(join(root, 'attachments', 'c4'))
  writeFileSync(join(root, 'attachments', 'unowned.txt'), 'not an attachment ID')
  const protectedIds = [report, origin, recent, pending, waiting, relay, queued, context, omitted, quoted, incomplete, ref('ad')].map(item => item.id).sort()
  expect([...activeAttachmentIds(store, ledger, new Date(cutoff).toISOString())].sort()).toEqual(protectedIds)
  const expired = [unreferenced, oldTrigger, endedReport, sent, consumed, removed].map(item => item.id).sort()
  expect(retireUnusedAttachments(root, store, ledger, { now }).sort()).toEqual(expired)
  const archive = join(root, 'retired-attachments')
  expect(readdirSync(archive).map(name => name.slice(0, 2)).sort()).toEqual(expired)
  for (const name of readdirSync(archive)) expect(readFileSync(join(archive, name), 'utf8')).toBe(name.slice(0, 2))
  expect(readdirSync(join(root, 'attachments')).sort()).toEqual([...protectedIds, internalTarget.id, fresh.id, boundary.id, 'c3', 'c4', 'unowned.txt'].sort())
  expect(readFileSync(join(root, 'outside'), 'utf8')).toBe('outside')
  expect(retireUnusedAttachments(root, store, ledger, { now })).toEqual([])
})

it('retains every historical report attachment on a live assignment even after a text-only report', () => {
  const first = file('d1'), second = file('d2'), incomplete = file('d3'), unused = file('d4')
  const working = ticket('history', first, 'origin')
  const assignment = working.assignments[0]!
  assignment.attachments = [first, second, { id: incomplete.id } as StoredImageRef]
  assignment.report = { state: 'progress', summary: 'Text only', at: old }
  store.tickets.save(working)
  expect([...activeAttachmentIds(store, ledger, new Date(cutoff).toISOString())].sort()).toEqual([first.id, second.id, incomplete.id].sort())
  expect(retireUnusedAttachments(root, store, ledger, { now })).toEqual([unused.id])
  expect(readdirSync(join(root, 'attachments')).sort()).toEqual([first.id, second.id, incomplete.id].sort())
})

it('protects explicitly selected after images for every nonterminal pending deployment after the ticket ends', () => {
  const states: PendingDeployState[] = ['merging', 'awaiting_pipeline', 'awaiting_decision', 'deploying', 'play_rejected', 'reporting', 'reported', 'held', 'manual', 'failed']
  const refs = states.map((state, index) => {
    const iid = index + 1, image = file(`e${iid}`), id = `ticket-${iid}`
    store.tickets.save(ticket(id, image, 'origin', true))
    store.set(KV.gitlab.pendingDeploy(iid), { ticketId: id, mrIid: iid, targetBranch: 'main', sourceHeadSha: 'source',
      mergeCommitSha: 'merged', mergeAttempts: 1, ticketTitle: id, originText: '', afterAttachment: image, quietUntilDeployed: true,
      state, updatedAt: old })
    return image.id
  })
  const since = new Date(cutoff).toISOString()
  expect([...activeAttachmentIds(store, ledger, since)].sort()).toEqual(refs.slice(0, 6).sort())
  expect(retireUnusedAttachments(root, store, ledger, { now }).sort()).toEqual(refs.slice(6).sort())
  for (let iid = 1; iid <= 6; iid++) {
    const record = store.get(KV.gitlab.pendingDeploy(iid))!
    store.set(KV.gitlab.pendingDeploy(iid), { ...record, state: 'reported' })
  }
  expect([...activeAttachmentIds(store, ledger, since)]).toEqual([])
  expect(retireUnusedAttachments(root, store, ledger, { now }).sort()).toEqual(refs.slice(0, 6).sort())
})
