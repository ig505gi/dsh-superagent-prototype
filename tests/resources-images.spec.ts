import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { frontdeskAnswerId, key, type StoredImageRef, type Trigger } from '../src/core/index.ts'
import { dingtalkKind, dingtalkTrigger, receiveDingtalk } from '../src/sources/dingtalk.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host
const clock = 1_760_000_000_000
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42])
const message = (id: string, offset: number, fields: Record<string, unknown> = {}) => ({ msgId: id, conversationId: 'group-a', conversationType: '2' as const,
  senderStaffId: 'alice', senderNick: 'Alice', robotCode: 'bot', createAt: clock + offset, msgtype: 'text', text: { content: id }, isInAtList: true, ...fields })
const save = async (source: StoredImageRef['source'] = 'message') => ({ ...await h.attachments.saveImage({ data: png, mediaType: 'image/png', name: 'test.png' }), source })
const read = (resource: string, owner = h.runtime.masterId, offset = 0, limit?: number) => h.runTool(owner, 'orchestrator_read', { resource, offset, ...(limit ? { limit } : {}) })

beforeEach(async () => {
  h = await startRuntime()
  h.runtime.sources.register({ ...dingtalkKind, channel: { ...dingtalkKind.channel!, send: vi.fn(async () => 'sent' as const) } })
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, dingtalk: { enabled: true, config: { groups: [{ id: 'group-a' }, { id: 'group-b' }] } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, dingtalk: { allowed: [{ id: 'alice' }], admission: {} } } } })
})
afterEach(async () => { vi.unstubAllGlobals(); await h.stop() })

it('projects stored images and quoted context in candidates, worker messages and trigger reads, with strict image ownership', async () => {
  const image = await save(), quoted = await save('reply'), elsewhere = await save()
  const own = dingtalkTrigger(message('own', 10), undefined, [image, quoted], { messageId: 'quote', senderName: 'Bob', text: 'Prior screenshot', images: [quoted] })
  const { sessionId } = await h.acceptedTicket(own)
  const other = dingtalkTrigger(message('other', 11, { conversationId: 'group-b' }), undefined, [elsewhere])
  const sameGroup = dingtalkTrigger(message('unrelated', 12), undefined, [elsewhere])
  h.runtime.receive(other); h.runtime.receive(sameGroup); await h.runtime.idle()
  const path = `trigger/${own.id}/image/${image.id}`
  const quotePath = `trigger/${own.id}/image/${quoted.id}`
  const projection = { images: [{ ...image, read: path }, { ...quoted, read: quotePath }], reply_to: { messageId: 'quote', senderName: 'Bob', text: 'Prior screenshot', images: [{ ...quoted, read: quotePath }] } }
  expect(h.relays(h.runtime.masterId).find(item => item.kind === 'candidate' && item.trigger_id === own.id)).toMatchObject({ ...projection, history_read: `dingtalk/${own.id}/history` })
  expect(h.relays(sessionId)[0]).toMatchObject({ trigger: projection })
  const workerMessage = h.agents.get(sessionId)!.inbox.nextTurn[0] ?? h.agents.get(sessionId)!.inbox.nextStep[0]
  expect(workerMessage?.content.filter(block => block.type === 'image')).toEqual([image, quoted].map(({ id, mediaType, name }) => ({ type: 'image', attachment: { id, mediaType, name } })))
  for (const owner of [h.runtime.masterId, sessionId]) {
    expect(await read(`trigger/${own.id}`, owner)).toMatchObject(projection)
    expect(await read(path, owner)).toEqual({ attachment_id: image.id, media_type: image.mediaType, name: image.name, bytes: image.bytes, source: 'message', image: { id: image.id, mediaType: image.mediaType, name: image.name } })
    expect(await read(quotePath, owner)).toMatchObject({ source: 'reply', attachment_id: quoted.id })
    await expect(read(`trigger/${own.id}/image/${elsewhere.id}`, owner)).rejects.toThrow('Unknown image')
    await expect(read(`${path}/extra`, owner)).rejects.toThrow('Unknown context resource')
  }
  expect(await read(`trigger/${other.id}/image/${elsewhere.id}`)).toMatchObject({ attachment_id: elsewhere.id })
  for (const trigger of [other, sameGroup]) {
    await expect(read(`trigger/${trigger.id}/image/${elsewhere.id}`, sessionId)).rejects.toThrow()
  }
  await expect(read(`dingtalk/${own.id}/history`, sessionId)).rejects.toThrow('belongs to the main Session')
})

it('pages only earlier human messages received by the same robot and includes only confirmed direct answers', async () => {
  const store = h.runtime.store, image = await save()
  const earlier: Trigger[] = Array.from({ length: 10 }, (_, i) => dingtalkTrigger(message(`prior-${i}`, i, { senderStaffId: i % 2 ? 'bob' : 'alice', senderNick: i % 2 ? 'Bob' : 'Alice' }), undefined, i === 9 ? [image] : []))
  for (const trigger of [...earlier, dingtalkTrigger(message('other-robot', 9, { robotCode: 'different' })), dingtalkTrigger(message('other-group', 9, { conversationId: 'group-b' })),
    { ...dingtalkTrigger(message('echo', 9)), human: false }, dingtalkTrigger(message('future', 100))]) store.triggers.save(trigger)
  const answer = (trigger: Trigger, text: string) => ({ id: frontdeskAnswerId(trigger), channel: trigger.channel!, kind: 'reply' as const, text })
  store.receipts.settle(answer(earlier[9]!, 'Sent to the same group'), 'sent')
  store.receipts.add(answer(earlier[8]!, 'Pending reply'))
  store.receipts.settle({ ...answer(earlier[7]!, 'Different robot reply'), channel: { ...earlier[7]!.channel!, address: { robotCode: 'different' } } }, 'sent')
  const ctx = h.runtime.context(dingtalkKind)
  await receiveDingtalk(ctx, message('current', 20))
  await h.runtime.idle()
  const id = key('dingtalk', 'group-a', 'current'), path = `dingtalk/${id}/history`
  const current = store.triggers.get(id)!
  expect((current.meta.context as { id: string }[]).map(item => item.id)).toEqual(earlier.slice(2).map(trigger => trigger.meta.messageId))
  const first = await read(path, h.runtime.masterId, 0, 2)
  expect(first).toEqual({ trigger_id: id, group: 'dingtalk:group-a', items: [
    { trigger_id: earlier[9]!.id, id: 'prior-9', from: 'bob', name: 'Bob', at: earlier[9]!.at, text: 'prior-9', images: [`trigger/${earlier[9]!.id}/image/${image.id}`], reply: 'Sent to the same group' },
    { trigger_id: earlier[8]!.id, id: 'prior-8', from: 'alice', name: 'Alice', at: earlier[8]!.at, text: 'prior-8' },
  ], next_offset: 2 })
  const second = await read(path, h.runtime.masterId, 2, 20)
  expect((second.items as { id: string; reply?: string }[]).map(item => item.id)).toEqual(earlier.slice(0, 8).reverse().map(trigger => trigger.meta.messageId))
  expect(second.next_offset).toBeNull()
  expect((second.items as { reply?: string }[]).every(item => item.reply === undefined)).toBe(true)
  await expect(read(`dingtalk/${id}/history/extra`)).rejects.toThrow('Unknown context resource')
})

it('persists a mention-only text quote and recovers it in later DingTalk group history', async () => {
  const store = h.runtime.store, ctx = h.runtime.context(dingtalkKind)
  await receiveDingtalk(ctx, message('quoted-only', 10, { chatbotNick: '机器人', text: { content: '@机器人',
    repliedMsg: { msgId: 'original', msgType: 'text', content: { text: '先把这里改成组织结构' } },
  } }))
  await h.runtime.idle()
  const id = key('dingtalk', 'group-a', 'quoted-only'), row = store.db.prepare('SELECT value FROM trigger WHERE id = ?').get(id)!
  expect(JSON.parse(String(row.value))).toMatchObject({ text: '[引用消息]', meta: { replyTo: { messageId: 'original', text: '先把这里改成组织结构' } } })

  await receiveDingtalk(ctx, message('quote-followup', 20))
  await h.runtime.idle()
  const followup = key('dingtalk', 'group-a', 'quote-followup'), summary = '[引用消息]\n[引用] 先把这里改成组织结构'
  expect(store.triggers.get(followup)?.meta.context).toEqual([expect.objectContaining({ id: 'quoted-only', text: summary })])
  expect(await read(`dingtalk/${followup}/history`)).toMatchObject({ items: [expect.objectContaining({ trigger_id: id, text: summary })] })
})

it('stores only attachment references from the real source context, excluding the callback credentials and download URL', async () => {
  const token = 'synthetic-oauth-value', downloadCode = 'synthetic-file-code', webhook = 'synthetic-session-webhook', secret = 'synthetic-app-secret'
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ accessToken: token }))
    .mockResolvedValueOnce(Response.json({ downloadUrl: `https://files.example.invalid/image?code=${downloadCode}` }))
    .mockResolvedValueOnce(new Response(png))
  vi.stubGlobal('fetch', fetchMock)
  await receiveDingtalk(h.runtime.context(dingtalkKind), message('intake', 30, { msgtype: 'picture', content: { downloadCode }, sessionWebhook: webhook }), {
    account: { clientId: 'source-fixture-app', clientSecret: secret }, lookup: async () => [{ address: '8.8.8.8', family: 4 }],
  })
  await h.runtime.idle()
  const id = key('dingtalk', 'group-a', 'intake'), row = h.runtime.store.db.prepare('SELECT value FROM trigger WHERE id = ?').get(id)!
  const saved = JSON.parse(String(row.value)) as Trigger
  expect(saved.meta.images).toEqual([expect.objectContaining({ mediaType: 'image/png', bytes: png.length, source: 'message' })])
  for (const value of [token, downloadCode, webhook, secret, 'files.example.invalid', 'downloadCode', 'sessionWebhook']) expect(String(row.value)).not.toContain(value)
  const [image] = saved.meta.images as StoredImageRef[]
  expect(Uint8Array.from(await h.attachments.read(image!.id))).toEqual(png)
})
