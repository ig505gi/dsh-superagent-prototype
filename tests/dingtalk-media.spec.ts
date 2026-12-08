import { randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { dingtalkAccessToken, downloadDingtalkPictures, type DingtalkLookup, type DingtalkPicture } from '../src/sources/dingtalk-media.ts'
import type { SourceAttachments } from '../src/sources/kind.ts'
import { sniffImage } from '../src/infra/image.ts'

const account = () => ({ clientId: randomUUID(), clientSecret: 'synthetic-credential' })
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
const pictures = (...codes: string[]): DingtalkPicture[] => codes.map(downloadCode => ({ downloadCode, source: 'message' }))
const publicLookup: DingtalkLookup = async () => [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }]
function storage(maxImageBytes = 10_000_000, maxMessageImageBytes = 20_000_000): SourceAttachments {
  return { imageLimits: { maxImageBytes, maxMessageImageBytes }, read: vi.fn(async () => png), has: () => true, size: () => png.length,
    retireImage: vi.fn(async () => {}),
    saveImage: vi.fn(async ({ data, mediaType, name }) => ({ id: randomUUID(), mediaType, name, bytes: data.byteLength })) }
}
function downloads(responses: Record<string, () => Response>, urls: Record<string, string> = {}) {
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const address = String(url)
    if (address.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: 'synthetic-token' })
    if (address.endsWith('/robot/messageFiles/download')) {
      const { downloadCode } = JSON.parse(String(init?.body)) as { downloadCode: string }
      expect(new Headers(init?.headers).get('x-acs-dingtalk-access-token')).toBe('synthetic-token')
      return Response.json({ downloadUrl: urls[downloadCode] ?? `https://files.example.invalid/${downloadCode}` })
    }
    expect(init?.redirect).toBe('manual')
    expect(new Headers(init?.headers).has('x-acs-dingtalk-access-token')).toBe(false)
    return responses[new URL(address).pathname.slice(1)]!()
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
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
  [Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'],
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

it('rejects claimed image MIME without matching magic, mismatched MIME, non-HTTPS URLs and redirects', async () => {
  const attachments = storage()
  const fetchMock = downloads({
    spoofed: () => new Response('not an image', { headers: { 'content-type': 'image/png' } }),
    mismatch: () => new Response(png, { headers: { 'content-type': 'image/jpeg' } }),
    redirect: () => new Response(null, { status: 302, headers: { location: 'http://files.example.invalid/redirected' } }),
    valid: () => new Response(png, { headers: { 'content-type': 'image/png' } }),
  }, { insecure: 'http://files.example.invalid/private-signed-url' })
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', pictures('spoofed', 'mismatch', 'insecure', 'redirect', 'valid'), undefined, publicLookup)
  expect(results).toEqual([{ error: expect.stringContaining('format') }, { error: expect.stringContaining('format') },
    { error: expect.stringContaining('HTTPS') }, { error: expect.stringContaining('302') }, { image: expect.objectContaining({ mediaType: 'image/png' }) }])
  expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('http:'))).toBe(false)
  expect(JSON.stringify(results)).not.toMatch(/private-signed-url|files\.example\.invalid/)
  expect(attachments.saveImage).toHaveBeenCalledOnce()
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
    .mockRejectedValueOnce(new Error('private DNS diagnostic'))
  const fetchMock = downloads({ valid: () => new Response(png) })
  const results = await downloadDingtalkPictures(attachments, account(), 'bot', pictures('valid', 'failed'))
  expect(lookup.mock.calls).toEqual([['files.example.invalid', { all: true }], ['files.example.invalid', { all: true }]])
  expect(fetchMock.mock.calls[2]![1]).toMatchObject({ redirect: 'manual', dispatcher: expect.any(Object) })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(results).toEqual([{ image: expect.any(Object) }, { error: 'DingTalk image hostname could not be resolved' }])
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
