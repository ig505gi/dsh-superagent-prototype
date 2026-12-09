import { randomUUID } from 'node:crypto'
import type { LookupAddress, LookupOptions } from 'node:dns'
import dns from 'node:dns/promises'
import type { LookupFunction } from 'node:net'
import { Agent } from 'undici'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dingtalkAccessToken, downloadDingtalkPictures, type DingtalkLookup, type DingtalkPicture } from '../src/sources/dingtalk-media.ts'
import type { SourceAttachments } from '../src/sources/kind.ts'
import { sniffImage } from '../src/infra/image.ts'

vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>()
  return { ...actual, Agent: vi.fn(function (options?: Agent.Options) { return new actual.Agent(options) }) }
})

const account = () => ({ clientId: randomUUID(), clientSecret: 'synthetic-credential' })
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])
const pictures = (...codes: string[]): DingtalkPicture[] => codes.map(downloadCode => ({ downloadCode, source: 'message' }))
const publicLookup: DingtalkLookup = async () => [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }]
function storage(maxImageBytes = 10_000_000, maxMessageImageBytes = 20_000_000): SourceAttachments {
  return { imageLimits: { maxImageBytes, maxMessageImageBytes }, read: vi.fn(async () => png), has: () => true, size: () => png.length,
    retireImage: vi.fn(async () => {}),
    saveImage: vi.fn(async ({ data, mediaType, name }) => ({ id: randomUUID(), mediaType, name, bytes: data.byteLength })) }
}
function downloads(responses: Record<string, () => Response>, urls: Record<string, string> = {}) {
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit & { dispatcher?: Agent }) => {
    const address = String(url)
    expect(new URL(address).protocol).toBe('https:')
    if (address.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: 'synthetic-token' })
    if (address.endsWith('/robot/messageFiles/download')) {
      const { downloadCode } = JSON.parse(String(init?.body)) as { downloadCode: string }
      expect(new Headers(init?.headers).get('x-acs-dingtalk-access-token')).toBe('synthetic-token')
      return Response.json({ downloadUrl: urls[downloadCode] ?? `https://files.example.invalid/${downloadCode}` })
    }
    expect(init?.redirect).toBe('manual')
    expect(init?.credentials).toBe('omit')
    const headers = new Headers(init?.headers)
    for (const name of ['x-acs-dingtalk-access-token', 'authorization', 'proxy-authorization', 'cookie']) expect(headers.has(name)).toBe(false)
    return responses[new URL(address).pathname.slice(1)]!()
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
function expectPinnedLookup(index: number, hostname: string, records: readonly LookupAddress[]) {
  const connect = vi.mocked(Agent).mock.calls[index]?.[0]?.connect
  expect(connect).toMatchObject({ lookup: expect.any(Function), rejectUnauthorized: true })
  const { lookup } = connect as { lookup: (hostname: string, options: number | LookupOptions, callback: Parameters<LookupFunction>[2]) => void }
  const callback = vi.fn(), ipv4 = records.find(record => record.family === 4)!, ipv6 = records.find(record => record.family === 6)!
  lookup(hostname, { all: true }, callback)
  lookup(hostname, 0, callback)
  lookup(hostname, 4, callback)
  lookup(hostname, 6, callback)
  lookup(hostname, { family: 'IPv6', all: true }, callback)
  lookup(hostname, { family: 'IPv4' }, callback)
  expect(callback.mock.calls).toEqual([[null, records], [null, records[0]!.address, records[0]!.family], [null, ipv4.address, 4], [null, ipv6.address, 6], [null, [ipv6]], [null, ipv4.address, 4]])
}
beforeEach(() => { vi.mocked(Agent).mockClear(); vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

it('shares one in-flight OAuth refresh, caches until five minutes before expiry, and separates accounts', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(1_760_000_000_000)
  const now = Date.now(), app = account(), pending = Promise.withResolvers<Response>()
  const fetchMock = vi.fn().mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json({ accessToken: 'other' }))
    .mockResolvedValueOnce(Response.json({ accessToken: 'refreshed', expireIn: 7200 }))
  vi.stubGlobal('fetch', fetchMock)
  const first = dingtalkAccessToken(app), second = dingtalkAccessToken({ ...app })
  expect(first).toBe(second)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  pending.resolve(Response.json({ accessToken: 'initial', expireIn: 7200 }))
  expect(await Promise.all([first, second])).toEqual(['initial', 'initial'])
  expect(await dingtalkAccessToken({ ...app, clientSecret: 'rotated-synthetic-credential' })).toBe('other')
  vi.setSystemTime(now + (7200 - 300) * 1000 - 1)
  expect(await dingtalkAccessToken(app)).toBe('initial')
  expect(fetchMock).toHaveBeenCalledTimes(2)
  vi.setSystemTime(now + (7200 - 300) * 1000)
  expect(await dingtalkAccessToken(app)).toBe('refreshed')
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it('abandons only the cancelled token waiter and retries failed refreshes with safe diagnostics', async () => {
  const app = account(), pending = Promise.withResolvers<Response>(), controller = new AbortController()
  const fetchMock = vi.fn().mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('private request diagnostic'))
    .mockResolvedValueOnce(Response.json({ accessToken: 'renewed', expireIn: 7200 }))
  vi.stubGlobal('fetch', fetchMock)
  const abandoned = dingtalkAccessToken(app, controller.signal), other = dingtalkAccessToken(app)
  controller.abort()
  await expect(abandoned).rejects.toThrow('abandoned')
  pending.resolve(Response.json({ accessToken: 'no-ttl' }))
  expect(await other).toBe('no-ttl')
  await expect(dingtalkAccessToken(app)).rejects.toThrow(/^DingTalk access token request failed$/)
  expect(await dingtalkAccessToken(app)).toBe('renewed')
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it.each([
  [png, 'image/png'],
  [jpeg, 'image/jpeg'],
  [Buffer.from('GIF89a'), 'image/gif'],
  [Buffer.from('RIFF0000WEBP'), 'image/webp'],
] as const)('detects image magic and stores the detected media format (%#)', async (bytes, mediaType) => {
  expect(sniffImage(bytes)).toBe(mediaType)
  const attachments = storage()
  const fetchMock = downloads({ valid: () => new Response(Uint8Array.from(bytes), { headers: { 'content-type': 'application/octet-stream' } }) })
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', pictures('valid'), undefined, publicLookup)
  expect(results).toEqual([{ image: expect.objectContaining({ mediaType, bytes: bytes.byteLength, source: 'message' }) }])
  expect(attachments.saveImage).toHaveBeenCalledOnce()
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it.each([
  [jpeg, 'Image/JPG; charset=binary', 'image/jpeg'],
  [png, 'binary/octet-stream', 'image/png'],
  [png, '', 'image/png'],
] as const)('accepts common OSS content types when the declared and detected types agree (%#)', async (bytes, contentType, mediaType) => {
  const attachments = storage()
  downloads({ valid: () => new Response(bytes, { headers: { 'content-type': contentType } }) })
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('valid'), undefined, publicLookup))
    .toEqual([{ image: expect.objectContaining({ mediaType }) }])
  expect(attachments.saveImage).toHaveBeenCalledOnce()
})

it('rejects claimed image MIME without matching magic, mismatched MIME and non-image content types', async () => {
  const attachments = storage()
  downloads({
    spoofed: () => new Response('not an image', { headers: { 'content-type': 'image/png' } }),
    mismatch: () => new Response(png, { headers: { 'content-type': 'image/jpeg' } }),
    alias: () => new Response(png, { headers: { 'content-type': 'image/jpg' } }),
    html: () => new Response(png, { headers: { 'content-type': 'text/html' } }),
    binary: () => new Response('not an image', { headers: { 'content-type': 'binary/octet-stream' } }),
    valid: () => new Response(png, { headers: { 'content-type': 'image/png' } }),
  })
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', pictures('spoofed', 'mismatch', 'alias', 'html', 'binary', 'valid'), undefined, publicLookup)
  expect(results).toEqual([...Array.from({ length: 5 }, () => ({ error: 'DingTalk image format is invalid or unsupported' })),
    { image: expect.objectContaining({ mediaType: 'image/png' }) }])
  expect(attachments.saveImage).toHaveBeenCalledOnce()
})

it.each(['', ':80'])('upgrades the initial HTTP signed URL to a pinned HTTPS download (port %s)', async port => {
  const attachments = storage(), lookup = vi.fn(publicLookup)
  const fetchMock = downloads({ valid: () => new Response(png) }, { valid: `http://files.example.invalid${port}/valid?signature=fixture-signature` })
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('valid'), undefined, lookup))
    .toEqual([{ image: expect.objectContaining({ mediaType: 'image/png' }) }])
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(String(fetchMock.mock.calls[2]![0])).toBe('https://files.example.invalid/valid?signature=fixture-signature')
  expect(lookup).toHaveBeenCalledExactlyOnceWith('files.example.invalid', { all: true })
  expectPinnedLookup(0, 'files.example.invalid', await publicLookup('files.example.invalid', { all: true }))
  expect(fetchMock.mock.calls[2]![1]?.dispatcher?.destroyed).toBe(true)
})

it('applies the same full public IP checks after upgrading HTTP URLs', async () => {
  const attachments = storage(), lookup = vi.fn<DingtalkLookup>().mockResolvedValue([{ address: '8.8.8.8', family: 4 }, { address: '10.1.2.3', family: 4 }])
  const fetchMock = downloads({}, { literal: 'http://127.0.0.1/blocked', mixed: 'http://files.example.invalid/blocked' })
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('literal', 'mixed'), undefined, lookup))
    .toEqual([{ error: expect.stringContaining('public IP') }, { error: expect.stringContaining('public IP') }])
  expect(lookup).toHaveBeenCalledExactlyOnceWith('files.example.invalid', { all: true })
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(Agent).not.toHaveBeenCalled()
  expect(attachments.saveImage).not.toHaveBeenCalled()
})

it.each([
  ['fixture-unparseable-url', 'DingTalk returned an unparseable image URL'],
  ['https://:fixture-value@files.example.invalid/valid', 'DingTalk returned an image URL with embedded credentials'],
  ['http://fixture-user@files.example.invalid/valid', 'DingTalk returned an image URL with embedded credentials'],
  ['ftp://files.example.invalid/valid', 'DingTalk returned an unsupported image URL protocol'],
  ['file:///fixture-image.png', 'DingTalk returned an unsupported image URL protocol'],
  ['data:image/png;base64,fixture', 'DingTalk returned an unsupported image URL protocol'],
  ['http://files.example.invalid:8080/valid?signature=fixture', 'DingTalk returned an HTTP image URL with a non-80 port'],
  ['http://files.example.invalid:443/valid', 'DingTalk returned an HTTP image URL with a non-80 port'],
])('rejects invalid initial URLs with a fixed, non-sensitive diagnostic (%#)', async (url, reason) => {
  const attachments = storage(), lookup = vi.fn(publicLookup)
  const fetchMock = downloads({}, { blocked: url })
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('blocked'), undefined, lookup)).toEqual([{ error: reason }])
  expect(console.warn).toHaveBeenCalledExactlyOnceWith('DingTalk image download failed', { reason, code: undefined })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(lookup).not.toHaveBeenCalled()
  expect(attachments.saveImage).not.toHaveBeenCalled()
})

it.each([
  { field: {}, empty: false, keys: 'code,errcode,message,errmsg,requestid,result' },
  { field: { downloadUrl: '' }, empty: true, keys: 'downloadUrl,code,errcode,message,errmsg,requestid,result' },
  { field: { downloadUrl: '   ' }, empty: false, keys: 'downloadUrl,code,errcode,message,errmsg,requestid,result' },
  { field: { downloadUrl: { nested: 'fixture-private-value' } }, empty: false, keys: 'downloadUrl,code,errcode,message,errmsg,requestid,result' },
])('diagnoses missing or unusable download URLs using only safe key names and counts (%#)', async ({ field, empty, keys }) => {
  const attachments = storage(), lookup = vi.fn(publicLookup)
  const result = { ...field, code: 'fixture-private-code', errcode: 'fixture-private-errcode', message: 'fixture-private-message',
    errmsg: 'fixture-private-errmsg', requestid: 'fixture-private-id', result: { nested: 'fixture-private-result' }, 'fixture-private-key': 'fixture-private-value' }
  const fetchMock = downloads({})
  fetchMock.mockImplementationOnce(fetchMock.getMockImplementation()!).mockResolvedValueOnce(Response.json(result))
  const reason = `DingTalk returned no image download URL (empty=${empty}, keys=${keys}, otherKeys=1)`
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', pictures('fixture-private-download-code'), undefined, lookup)
  expect(results).toEqual([{ error: reason }])
  expect(console.warn).toHaveBeenCalledExactlyOnceWith('DingTalk image download failed', { reason, code: undefined })
  expect(JSON.stringify([results, vi.mocked(console.warn).mock.calls])).not.toContain('fixture-private')
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(lookup).not.toHaveBeenCalled()
  expect(attachments.saveImage).not.toHaveBeenCalled()
})

it.each([{ statuses: [302] }, { statuses: [301, 303] }, { statuses: [307, 308] }])('follows one or two HTTPS redirects with a fresh validated and pinned TLS connection for every hop (%#)', async ({ statuses }) => {
  const attachments = storage()
  const initialUrl = 'https://media.example.invalid/media/download.to?signature=fixture-first'
  const intermediateUrl = 'https://oss.example.invalid/next'
  const finalUrl = 'https://oss.example.invalid/valid?signature=fixture-last'
  const urls = statuses.length === 1 ? [initialUrl, finalUrl] : [initialUrl, intermediateUrl, finalUrl]
  const locations = statuses.length === 1 ? [finalUrl] : [intermediateUrl, '/valid?signature=fixture-last']
  const redirects = statuses.map((status, index) => new Response('fixture redirect body', { status, headers: { location: locations[index]! } }))
  const cancels = redirects.map(response => vi.spyOn(response.body!, 'cancel'))
  const checkedRecords = [
    [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }],
    [{ address: '1.1.1.1', family: 4 }, { address: '2001:4860:4860::8888', family: 6 }],
    [{ address: '9.9.9.9', family: 4 }, { address: '2620:fe::fe', family: 6 }],
  ].slice(0, urls.length)
  const lookup = vi.fn<DingtalkLookup>()
  for (const [index, records] of checkedRecords.entries()) {
    lookup.mockImplementationOnce(async () => {
      if (index > 0) {
        expect(cancels[index - 1]).toHaveBeenCalledOnce()
        expect(vi.mocked(Agent).mock.instances[index - 1]?.destroyed).toBe(true)
      }
      return records
    })
  }
  const fetchMock = downloads({ 'media/download.to': () => redirects[0]!, next: () => redirects[1]!, valid: () => new Response(png) }, { start: initialUrl })
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('start'), undefined, lookup))
    .toEqual([{ image: expect.objectContaining({ mediaType: 'image/png' }) }])
  expect(lookup.mock.calls).toEqual(urls.map(url => [new URL(url).hostname, { all: true }]))
  const requests = fetchMock.mock.calls.slice(2)
  expect(requests.map(([url]) => String(url))).toEqual(urls)
  expect(requests[0]![1]?.signal).toBeInstanceOf(AbortSignal)
  expect(new Set(requests.map(([, init]) => init?.signal)).size).toBe(1)
  expect(new Set(requests.map(([, init]) => init?.dispatcher)).size).toBe(urls.length)
  expect(Agent).toHaveBeenCalledTimes(urls.length)
  for (const [index, [url, init]] of requests.entries()) {
    expectPinnedLookup(index, new URL(url).hostname, checkedRecords[index]!)
    expect(init?.dispatcher).toBe(vi.mocked(Agent).mock.instances[index])
    expect(init?.dispatcher?.destroyed).toBe(true)
  }
  for (const cancel of cancels) expect(cancel).toHaveBeenCalledOnce()
  expect(attachments.saveImage).toHaveBeenCalledOnce()
  expect(console.warn).not.toHaveBeenCalled()
})

it.each([
  ['http://files.example.invalid/next', 'DingTalk returned an unsupported image URL protocol', false],
  ['https://fixture-user@files.example.invalid/next', 'DingTalk returned an image URL with embedded credentials', false],
  ['https://[invalid', 'DingTalk returned an unparseable image URL', false],
  ['https://127.0.0.1/next', 'DingTalk image URL must resolve only to public IP addresses', false],
  ['https://redirect.example.invalid/next', 'DingTalk image URL must resolve only to public IP addresses', true],
] as const)('rejects unsafe redirect targets and destroys the previous connection (%#)', async (location, reason, resolveTarget) => {
  const attachments = storage()
  const lookup = vi.fn<DingtalkLookup>().mockImplementationOnce(publicLookup)
    .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }, { address: '192.168.1.2', family: 4 }])
  const redirect = new Response('fixture redirect body', { status: 302, headers: { location } })
  const cancel = vi.spyOn(redirect.body!, 'cancel')
  const fetchMock = downloads({ start: () => redirect })
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('start'), undefined, lookup)).toEqual([{ error: reason }])
  expect(lookup.mock.calls).toEqual([['files.example.invalid', { all: true }], ...(resolveTarget ? [['redirect.example.invalid', { all: true }]] : [])])
  expect(cancel).toHaveBeenCalledOnce()
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(Agent).toHaveBeenCalledOnce()
  expect(fetchMock.mock.calls[2]![1]?.dispatcher?.destroyed).toBe(true)
  expect(attachments.saveImage).not.toHaveBeenCalled()
  expect(console.warn).toHaveBeenCalledExactlyOnceWith('DingTalk image download failed', { reason, code: undefined })
})

it('rejects a redirect response without a location', async () => {
  const attachments = storage(), lookup = vi.fn(publicLookup)
  const redirect = new Response('fixture redirect body', { status: 302 })
  const cancel = vi.spyOn(redirect.body!, 'cancel')
  const fetchMock = downloads({ start: () => redirect })
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('start'), undefined, lookup))
    .toEqual([{ error: 'DingTalk image fetch failed with HTTP 302' }])
  expect(cancel).toHaveBeenCalledOnce()
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(lookup).toHaveBeenCalledOnce()
  expect(fetchMock.mock.calls[2]![1]?.dispatcher?.destroyed).toBe(true)
  expect(attachments.saveImage).not.toHaveBeenCalled()
})

it('rejects a third redirect and cancels every redirect body', async () => {
  const attachments = storage(), lookup = vi.fn(publicLookup)
  const redirects = ['second', 'third', 'fourth'].map(next => new Response('fixture redirect body', { status: 302, headers: { location: `/${next}` } }))
  const cancels = redirects.map(response => vi.spyOn(response.body!, 'cancel'))
  const fetchMock = downloads({ start: () => redirects[0]!, second: () => redirects[1]!, third: () => redirects[2]! })
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('start'), undefined, lookup))
    .toEqual([{ error: 'DingTalk image redirect limit exceeded' }])
  expect(fetchMock.mock.calls.slice(2).map(([url]) => new URL(url).pathname)).toEqual(['/start', '/second', '/third'])
  expect(lookup.mock.calls).toEqual(Array.from({ length: 3 }, () => ['files.example.invalid', { all: true }]))
  expect(Agent).toHaveBeenCalledTimes(3)
  for (const cancel of cancels) expect(cancel).toHaveBeenCalledOnce()
  expect(vi.mocked(Agent).mock.instances.every(agent => agent.destroyed)).toBe(true)
  expect(attachments.saveImage).not.toHaveBeenCalled()
})

it.each([
  ['ECONNRESET', 'ECONNRESET'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_CERT_ALTNAME_INVALID'],
  ['FIXTURE_PRIVATE_CODE', undefined],
])('logs only allowlisted network error codes and a safe reason on download failure (%#)', async (code, safeCode) => {
  const attachments = storage(), signedUrl = 'https://files.example.invalid/failed?signature=fixture-private-signature'
  const fetchMock = downloads({ failed: () => { throw new TypeError(`fixture-private fetch diagnostic ${signedUrl}`, {
    cause: Object.assign(new Error('fixture-private DNS or TLS diagnostic'), { code }),
  }) } }, { failed: signedUrl })
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', pictures('failed'), undefined, publicLookup)
  expect(results).toEqual([{ error: 'DingTalk image download failed' }])
  expect(console.warn).toHaveBeenCalledExactlyOnceWith('DingTalk image download failed', { reason: 'DingTalk image download failed', code: safeCode })
  expect(JSON.stringify([results, vi.mocked(console.warn).mock.calls])).not.toMatch(/files\.example\.invalid|fixture-private|FIXTURE_PRIVATE/)
  expect(fetchMock.mock.calls[2]![1]?.dispatcher?.destroyed).toBe(true)
  expect(attachments.saveImage).not.toHaveBeenCalled()
})

it('preserves only a safe cause code when the signed URL request itself fails', async () => {
  const attachments = storage(), lookup = vi.fn(publicLookup)
  const fetchMock = downloads({})
  fetchMock.mockImplementationOnce(fetchMock.getMockImplementation()!).mockRejectedValueOnce(new TypeError('fixture-private request diagnostic', {
    cause: Object.assign(new Error('fixture-private transport diagnostic'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
  }))
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('failed'), undefined, lookup))
    .toEqual([{ error: 'DingTalk request failed' }])
  expect(console.warn).toHaveBeenCalledExactlyOnceWith('DingTalk image download failed', { reason: 'DingTalk request failed', code: 'UND_ERR_CONNECT_TIMEOUT' })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(lookup).not.toHaveBeenCalled()
  expect(attachments.saveImage).not.toHaveBeenCalled()
})

it('checks Content-Length and streaming bytes, and enforces the total attachment budget without dropping the good images', async () => {
  const attachments = storage(12, 18)
  downloads({
    declared: () => new Response(png, { headers: { 'content-length': '13' } }),
    streamed: () => new Response(new ReadableStream({ start(controller) { controller.enqueue(png); controller.enqueue(png); controller.close() } })),
    valid: () => new Response(png),
  })
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', pictures('declared', 'streamed', 'valid', 'valid', 'valid'), undefined, publicLookup)
  expect(results).toEqual([{ error: expect.stringContaining('byte limit') }, { error: expect.stringContaining('byte limit') },
    { image: expect.objectContaining({ bytes: 9 }) }, { image: expect.objectContaining({ bytes: 9 }) }, { error: expect.stringContaining('message image byte limit') }])
  expect(attachments.saveImage).toHaveBeenCalledTimes(2)
})

it('holds the hard 10 MB image and six-picture message limits even when storage allows more', async () => {
  const attachments = storage(30_000_000, 30_000_000)
  const fetchMock = downloads({ oversized: () => new Response(png, { headers: { 'content-length': '10000001' } }), valid: () => new Response(png) })
  const input = [...pictures('oversized', 'valid', 'valid', 'valid', 'valid', 'valid'), { downloadCode: 'valid', source: 'reply' as const }]
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', input, undefined, publicLookup)
  expect(results[0]).toEqual({ error: expect.stringContaining('byte limit') })
  expect(results[6]).toEqual({ error: expect.stringContaining('count limit') })
  expect(attachments.saveImage).toHaveBeenCalledTimes(5)
  expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/robot/messageFiles/download'))).toHaveLength(6)
})

it('reports missing credential or storage capabilities for the picture without calling the network', async () => {
  const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock)
  expect(await downloadDingtalkPictures(undefined, account(), 'bot', pictures('valid'))).toEqual([{ error: expect.any(String) }])
  expect(await downloadDingtalkPictures(storage(), undefined, 'bot', pictures('valid'))).toEqual([{ error: expect.any(String) }])
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each([
  'localhost', 'LOCALHOST.', 'host.local', 'host.internal.', '127.0.0.1', '127.255.255.255',
  '10.0.0.1', '172.31.255.255', '192.168.1.2', '169.254.169.254', '100.100.100.200', '0.1.2.3',
  '192.0.2.1', '198.18.0.1', '224.0.0.1', '240.1.2.3', '255.255.255.255',
  '[::]', '[::1]', '[fc00::1]', '[fd00::1]', '[fe80::1]', '[ff02::1]', '[2001:db8::1]', '[::ffff:127.0.0.1]', '[::ffff:10.0.0.1]',
])('refuses local or reserved download URL hosts before downloading (%s)', async host => {
  const attachments = storage(), lookup = vi.fn(publicLookup)
  const fetchMock = downloads({}, { blocked: `https://${host}/unavailable?signature=synthetic-private` })
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', pictures('blocked'), undefined, lookup)
  expect(results).toEqual([{ error: expect.stringContaining('public IP') }])
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(lookup).not.toHaveBeenCalled()
  expect(attachments.saveImage).not.toHaveBeenCalled()
  expect(JSON.stringify(results)).not.toContain('synthetic-private')
})

it.each([
  { records: [{ address: '10.1.2.3', family: 4 }] },
  { records: [{ address: '8.8.8.8', family: 4 }, { address: '169.254.169.254', family: 4 }] },
  { records: [{ address: '2606:4700:4700::1111', family: 6 }, { address: 'fe80::12', family: 6 }] },
  { records: [{ address: '8.8.8.8', family: 4 }, { address: '::ffff:192.168.1.2', family: 6 }] },
  { records: [] },
])('fails closed when any DNS record is non-public or there are no records (%#)', async ({ records }) => {
  const attachments = storage(), lookup = vi.fn<DingtalkLookup>().mockResolvedValue(records)
  const fetchMock = downloads({})
  expect(await downloadDingtalkPictures(attachments, account(), 'bot', pictures('blocked'), undefined, lookup))
    .toEqual([{ error: expect.stringContaining('public IP') }])
  expect(lookup).toHaveBeenCalledExactlyOnceWith('files.example.invalid', { all: true })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(attachments.saveImage).not.toHaveBeenCalled()
})

it('uses the default all-address DNS lookup, pins the checked records to the HTTPS request, and hides DNS failures', async () => {
  const attachments = storage(), lookup = vi.spyOn(dns as { lookup: DingtalkLookup }, 'lookup')
    .mockResolvedValueOnce([...await publicLookup('files.example.invalid', { all: true })])
    .mockRejectedValueOnce(Object.assign(new Error('private DNS diagnostic'), { code: 'EAI_AGAIN' }))
  const fetchMock = downloads({ valid: () => new Response(png) })
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', pictures('valid', 'failed'))
  expect(lookup.mock.calls).toEqual([['files.example.invalid', { all: true }], ['files.example.invalid', { all: true }]])
  expect(fetchMock.mock.calls[2]![1]).toMatchObject({ redirect: 'manual', dispatcher: expect.any(Object) })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(results).toEqual([{ image: expect.any(Object) }, { error: 'DingTalk image hostname could not be resolved' }])
  expect(console.warn).toHaveBeenCalledExactlyOnceWith('DingTalk image download failed', { reason: 'DingTalk image hostname could not be resolved', code: 'EAI_AGAIN' })
  expect(attachments.saveImage).toHaveBeenCalledOnce()
})

it('times out a hanging DNS lookup within the remaining picture budget and continues to the next image', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const attachments = storage(), signedUrl = Promise.withResolvers<Response>()
  const fetchMock = downloads({ valid: () => new Response(png) })
  fetchMock.mockImplementationOnce(fetchMock.getMockImplementation()!).mockReturnValueOnce(signedUrl.promise)
  const lookup = vi.fn<DingtalkLookup>().mockImplementationOnce(() => new Promise(() => {})).mockImplementation(publicLookup)
  const complete = vi.fn()
  const pending = downloadDingtalkPictures(attachments, account(), 'bot', pictures('slow', 'valid'), undefined, lookup)
    .then(results => { complete(results); return results })
  await vi.advanceTimersByTimeAsync(0)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  // The signed URL request has consumed all but 50 ms of the 20-second picture deadline.
  await vi.advanceTimersByTimeAsync(19_950)
  signedUrl.resolve(Response.json({ downloadUrl: 'https://files.example.invalid/slow' }))
  await vi.advanceTimersByTimeAsync(0)
  expect(lookup).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(49)
  expect(complete).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(complete).toHaveBeenCalledOnce()
  expect(await pending).toEqual([{ error: 'DingTalk image hostname resolution timed out' }, { image: expect.any(Object) }])
  expect(attachments.saveImage).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('uses the remaining picture deadline for DNS resolution after a redirect', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const attachments = storage(), firstImageResponse = Promise.withResolvers<Response>()
  const fetchMock = downloads({})
  const response = new Response('fixture redirect body', { status: 302, headers: { location: 'https://oss.example.invalid/valid' } })
  const cancel = vi.spyOn(response.body!, 'cancel')
  fetchMock.mockImplementationOnce(fetchMock.getMockImplementation()!).mockImplementationOnce(fetchMock.getMockImplementation()!)
    .mockReturnValueOnce(firstImageResponse.promise)
  const lookup = vi.fn<DingtalkLookup>().mockImplementationOnce(publicLookup).mockImplementationOnce(() => new Promise(() => {}))
  const complete = vi.fn()
  const pending = downloadDingtalkPictures(attachments, account(), 'bot', pictures('start'), undefined, lookup)
    .then(results => { complete(results); return results })
  await vi.advanceTimersByTimeAsync(0)
  expect(fetchMock).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(19_950)
  firstImageResponse.resolve(response)
  await vi.advanceTimersByTimeAsync(0)
  expect(lookup).toHaveBeenNthCalledWith(2, 'oss.example.invalid', { all: true })
  expect(cancel).toHaveBeenCalledOnce()
  expect(fetchMock.mock.calls[2]![1]?.dispatcher?.destroyed).toBe(true)
  await vi.advanceTimersByTimeAsync(49)
  expect(complete).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(complete).toHaveBeenCalledOnce()
  expect(await pending).toEqual([{ error: 'DingTalk image hostname resolution timed out' }])
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(attachments.saveImage).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it.each([
  () => new Response('private diagnostic', { status: 401 }),
  () => Response.json({ code: 'InvalidAuthentication', message: 'private diagnostic' }, { status: 400 }),
  () => Response.json({ errcode: 40014, errmsg: 'private diagnostic' }),
  () => Response.json({ errcode: '42001', errmsg: 'private diagnostic' }),
])('refreshes an unexpectedly invalid cached token once for downloads and reuses the refreshed token (%#)', async invalid => {
  const attachments = storage(), app = account(), tokens: string[] = []
  let oauth = 0
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith('/oauth2/accessToken')) return Response.json({ accessToken: `fixture-${++oauth}`, expireIn: 7200 })
    if (String(url).endsWith('/robot/messageFiles/download')) {
      tokens.push(new Headers(init?.headers).get('x-acs-dingtalk-access-token')!)
      return tokens.length === 1 ? invalid() : Response.json({ downloadUrl: 'https://files.example.invalid/valid' })
    }
    return new Response(png)
  })
  vi.stubGlobal('fetch', fetchMock)
  await dingtalkAccessToken(app)
  const results = await downloadDingtalkPictures(attachments, app, 'bot', pictures('first', 'second'), undefined, publicLookup)
  expect(results.every(result => 'image' in result)).toBe(true)
  expect(tokens).toEqual(['fixture-1', 'fixture-2', 'fixture-2'])
  expect(oauth).toBe(2)
  expect(await dingtalkAccessToken(app)).toBe('fixture-2')
  expect(oauth).toBe(2)
})

it('stops after one failed refresh retry, clears the rejected token and never exposes the response body', async () => {
  const app = account(), attachments = storage()
  let oauth = 0, attempts = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
    if (String(url).endsWith('/oauth2/accessToken')) return Response.json({ accessToken: `fixture-${++oauth}`, expireIn: 7200 })
    if (String(url).endsWith('/robot/messageFiles/download')) {
      attempts++
      return Response.json({ code: 'InvalidAuthentication', message: 'private diagnostic' }, { status: 401 })
    }
    throw new Error('Unexpected image download')
  }))
  expect(await downloadDingtalkPictures(attachments, app, 'bot', pictures('first'), undefined, publicLookup))
    .toEqual([{ error: 'DingTalk access token expired' }])
  expect([oauth, attempts]).toEqual([2, 2])
  expect(attachments.saveImage).not.toHaveBeenCalled()
  expect(await dingtalkAccessToken(app)).toBe('fixture-3')
})
