/** DingTalk OAuth, inbound image downloads and outbound media uploads. */
import { createHash } from 'node:crypto'
import type { LookupAddress, LookupOptions } from 'node:dns'
import dns from 'node:dns/promises'
import { readFile } from 'node:fs/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { isAbsolute } from 'node:path'
import { Agent } from 'undici'
import { isAttachmentId, type StoredImageRef } from '../core/model.ts'
import { IMAGE_EXTENSIONS, sniffImage } from '../infra/image.ts'
import { PermanentAttachmentError, type SourceAttachments } from './kind.ts'

const API = 'https://api.dingtalk.com/v1.0/'
const TIMEOUT_MS = 20_000, TOKEN_REFRESH_MS = 5 * 60_000
const MAX_IMAGES = 6, MAX_IMAGE_BYTES = 10_000_000
export const DINGTALK_ATTACHMENT_TYPES = ['image/png', 'image/jpeg', 'image/gif'] as const
export interface DingtalkAccount { clientId: string; clientSecret: string }
/** Only fixed diagnostics, HTTP status codes and allowlisted response key metadata may reach the stored message. */
class MediaError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) { super(message) }
}
/** A credential rejection that permits one refresh without exposing the upstream response. */
class ExpiredTokenError extends MediaError {
  constructor() { super('DingTalk access token expired', 401) }
}
const errorText = (error: unknown): string => error instanceof MediaError ? error.message : 'DingTalk image download failed'
const SAFE_CAUSE_CODES = new Set([
  'AbortError', 'TimeoutError',
  'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_ABORTED',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
])
function safeCauseCode(error: unknown): string | undefined {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null
  const code = failure?.cause?.code ?? (error instanceof DOMException ? error.name : failure?.code)
  return typeof code === 'string' && SAFE_CAUSE_CODES.has(code) ? code : undefined
}
const deadline = (signal?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  return signal ? AbortSignal.any([timeout, signal]) : timeout
}

async function readCredential(name: 'DINGTALK_CLIENT_ID' | 'DINGTALK_CLIENT_SECRET'): Promise<string | undefined> {
  const fileName = `${name}_FILE`
  const inline = process.env[name], file = process.env[fileName]
  if (file === undefined) return inline?.trim()
  if (inline !== undefined) throw new Error(`Set only one of ${name} and ${fileName}`)
  if (!isAbsolute(file)) throw new Error(`${fileName} must be an absolute path`)
  let value: string
  try { value = (await readFile(file, 'utf8')).replace(/\r?\n$/, '') }
  catch { throw new Error(`Cannot read ${fileName}`) }
  if (!value.trim()) throw new Error(`${fileName} is empty`)
  return value
}
export async function dingtalkCredentials(): Promise<DingtalkAccount | undefined> {
  const [clientId, clientSecret] = await Promise.all([readCredential('DINGTALK_CLIENT_ID'), readCredential('DINGTALK_CLIENT_SECRET')])
  return clientId && clientSecret ? { clientId, clientSecret } : undefined
}

const EXPIRED_TOKEN_CODES = new Set(['InvalidAuthentication', 'InvalidAccessToken', '40014', '42001'])
async function apiResult(response: Response, operation: string, authenticated: boolean): Promise<unknown> {
  if (authenticated && response.status === 401) {
    await response.body?.cancel().catch(() => {})
    throw new ExpiredTokenError()
  }
  let result: unknown
  try { result = await response.json() } catch {
    if (response.ok) throw new MediaError(`${operation} returned invalid JSON`)
  }
  const { code, errcode } = (result ?? {}) as { code?: unknown; errcode?: unknown }
  if (authenticated && [code, errcode].some(value => (typeof value === 'string' || typeof value === 'number')
    && EXPIRED_TOKEN_CODES.has(String(value)))) throw new ExpiredTokenError()
  if (!response.ok) throw new MediaError(`${operation} failed with HTTP ${response.status}`, response.status)
  return result
}

/** Only fixed DingTalk API paths; never report a response body or a credential-bearing request error. */
export async function dingtalkRequest(path: string, body: unknown, accessToken?: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(API + path, { method: 'POST', redirect: 'manual', signal: deadline(signal),
    headers: { 'content-type': 'application/json', ...(accessToken ? { 'x-acs-dingtalk-access-token': accessToken } : {}) }, body: JSON.stringify(body) })
    .catch(error => { throw new MediaError('DingTalk request failed', undefined, safeCauseCode(error)) })
  return apiResult(response, 'DingTalk request', !!accessToken)
}

type TokenEntry = { token?: string; refreshAt?: number; pending?: Promise<string> }
const tokens = new Map<string, TokenEntry>()
const accountKey = (account: DingtalkAccount) => createHash('sha256').update(JSON.stringify([account.clientId, account.clientSecret])).digest('hex')

/** An aborted waiter must not cancel a token refresh shared with other requests. */
function waitForToken(pending: Promise<string>, signal?: AbortSignal): Promise<string> {
  if (!signal) return pending
  return new Promise((resolve, reject) => {
    const abort = () => reject(new MediaError('DingTalk token request abandoned'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    pending.then(value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) })
  })
}

/** The v1.0 token is shared across intake and group sending. Refresh five minutes before expiry. */
export function dingtalkAccessToken(account: DingtalkAccount, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new MediaError('DingTalk token request abandoned'))
  const key = accountKey(account), entry = tokens.get(key)
  if (entry?.pending) return waitForToken(entry.pending, signal)
  if (entry?.token && (entry.refreshAt ?? 0) > Date.now()) return Promise.resolve(entry.token)
  const requestedAt = Date.now()
  const pending = dingtalkRequest('oauth2/accessToken', { appKey: account.clientId, appSecret: account.clientSecret }).then(value => {
    const { accessToken, expireIn } = (value ?? {}) as { accessToken?: unknown; expireIn?: unknown }
    if (typeof accessToken !== 'string' || !accessToken) throw new MediaError('DingTalk returned no access token')
    const seconds = typeof expireIn === 'number' || typeof expireIn === 'string' ? Number(expireIn) : 0
    // A response without a usable TTL is safe for this call only.
    if (Number.isFinite(seconds) && seconds * 1000 > TOKEN_REFRESH_MS) {
      tokens.set(key, { token: accessToken, refreshAt: requestedAt + seconds * 1000 - TOKEN_REFRESH_MS })
    } else tokens.delete(key)
    return accessToken
  }).catch(() => { tokens.delete(key); throw new MediaError('DingTalk access token request failed') })
  tokens.set(key, { pending })
  return waitForToken(pending, signal)
}

/** Share the token for a batch of requests, refreshing at most once per request after an explicit authentication failure. */
export type DingtalkAuth = <T>(request: (token: string) => Promise<T>, signal?: AbortSignal) => Promise<T>
export function dingtalkAuth(account: DingtalkAccount, token?: string): DingtalkAuth {
  const key = accountKey(account)
  return async (request, signal) => {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      const current = token ??= await dingtalkAccessToken(account, signal)
      try { return await request(current) } catch (error) {
        if (!(error instanceof ExpiredTokenError)) throw error
        // An old request must not evict a newer token or an in-flight refresh for the same account.
        if (tokens.get(key)?.token === current) tokens.delete(key)
        if (token === current) token = undefined
        if (attempt === 1) throw error
      }
    }
  }
}

/** Authentication expiry, timeouts, conflicts and throttling can recover on retry. */
function permanentHttp(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 408, 409, 425, 429].includes(status)
}
export const permanentDingtalkFailure = (error: unknown): boolean =>
  error instanceof MediaError && error.status !== undefined && permanentHttp(error.status)

const MEDIA_TTL_MS = 24 * 60 * 60_000, MEDIA_CACHE_LIMIT = 256
const mediaIds = new Map<string, { account: string; mediaId: string; expiresAt: number }>()
/** Explicit legacy API errors for invalid media type, file, size or missing/empty media data. */
const INVALID_MEDIA = new Set([40004, 40005, 40006, 41005, 44001, 45001])
const validMediaId = (value: unknown): value is string => typeof value === 'string' && /^[\w@+=/.-]+$/.test(value)

/** Upload one image using the v1.0 OAuth token; cache successful IDs for retries of this same stored attachment. */
export async function uploadDingtalkImage(account: DingtalkAccount, image: StoredImageRef, data: Uint8Array,
  token?: string | DingtalkAuth, signal?: AbortSignal): Promise<string> {
  if (!isAttachmentId(image.id) || !DINGTALK_ATTACHMENT_TYPES.some(type => type === image.mediaType)
    || data.byteLength > MAX_IMAGE_BYTES || sniffImage(data) !== image.mediaType) {
    throw new PermanentAttachmentError('DingTalk does not accept this stored image format or size')
  }
  const accountId = accountKey(account), cached = mediaIds.get(image.id)
  if (cached?.account === accountId && cached.expiresAt > Date.now()) return cached.mediaId
  const authenticate = typeof token === 'function' ? token : dingtalkAuth(account, token)
  const mediaId = await authenticate(async accessToken => {
    const form = new FormData()
    form.append('media', new Blob([Buffer.from(data)], { type: image.mediaType }), `${image.id}.${IMAGE_EXTENSIONS[image.mediaType]}`)
    // The legacy media endpoint accepts the v1.0 token. The URL contains a credential, so errors must never quote it.
    const response = await fetch(`https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(accessToken)}&type=image`,
      { method: 'POST', redirect: 'manual', signal: deadline(signal), body: form })
      .catch(() => { throw new MediaError('DingTalk image upload failed') })
    const result = await apiResult(response, 'DingTalk image upload', true).catch(error => {
      if (error instanceof MediaError && permanentDingtalkFailure(error)) throw new PermanentAttachmentError(error.message)
      throw error
    })
    const { errcode, media_id } = (result ?? {}) as { errcode?: unknown; media_id?: unknown }
    if (typeof errcode === 'number' && INVALID_MEDIA.has(errcode)) throw new PermanentAttachmentError('DingTalk rejected the uploaded image')
    if (errcode !== 0 || !validMediaId(media_id)) throw new MediaError('DingTalk image upload returned no media ID')
    return media_id
  }, signal)
  mediaIds.delete(image.id)
  mediaIds.set(image.id, { account: accountId, mediaId, expiresAt: Date.now() + MEDIA_TTL_MS })
  while (mediaIds.size > MEDIA_CACHE_LIMIT) mediaIds.delete(mediaIds.keys().next().value!)
  return mediaId
}

/** Input codes are transient; outcomes are safe to retain in the Trigger. */
export interface DingtalkPicture { downloadCode?: string; source: 'message' | 'reply' }
export type PictureResult = { image: StoredImageRef } | { error: string }
export type DingtalkLookup = (hostname: string, options: { all: true }) => Promise<readonly LookupAddress[]>

const localAddresses = new BlockList()
for (const [base, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) localAddresses.addSubnet(base, prefix, 'ipv4')
for (const [base, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  localAddresses.addSubnet(base, prefix, 'ipv6')
}
const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')
const mappedIPv4 = new BlockList()
mappedIPv4.addSubnet('::ffff:0:0', 96, 'ipv6')

/** Only global unicast addresses. BlockList also checks mapped IPv4 against IPv4 subnets. */
function publicAddress({ address, family }: LookupAddress): boolean {
  if (!family || isIP(address) !== family || address.includes('%')) return false
  const type = family === 4 ? 'ipv4' : 'ipv6'
  return !localAddresses.check(address, type)
    && (family === 4 || globalIPv6.check(address, 'ipv6') || mappedIPv4.check(address, 'ipv6'))
}

async function publicDownloadAddresses(url: URL, lookup: DingtalkLookup, remaining: number, signal: AbortSignal): Promise<LookupAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, ''), name = hostname.toLowerCase().replace(/\.+$/, '')
  const refused = () => new MediaError('DingTalk image URL must resolve only to public IP addresses')
  if (/^(?:.*\.)?(?:localhost|local|internal)$/.test(name)) throw refused()
  const family = isIP(hostname)
  let addresses: readonly LookupAddress[]
  let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined
  const timedOut = new MediaError('DingTalk image hostname resolution timed out')
  try {
    if (remaining <= 0) throw timedOut
    signal.throwIfAborted()
    addresses = family ? [{ address: hostname, family }] : await Promise.race([
      lookup(hostname, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timedOut), remaining)
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      }),
    ])
  } catch (error) {
    if (error === timedOut || signal.aborted && signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') throw timedOut
    throw new MediaError('DingTalk image hostname could not be resolved', undefined, safeCauseCode(error))
  } finally {
    clearTimeout(timer)
    if (abort) signal.removeEventListener('abort', abort)
  }
  if (!addresses.length || !addresses.every(publicAddress)) throw refused()
  return addresses.map(address => ({ ...address }))
}

/** The HTTPS connection must use the checked records; a second DNS resolution could change their addresses. */
function pinnedLookup(addresses: LookupAddress[]): LookupFunction {
  return (_hostname, options: number | LookupOptions, callback) => {
    const requested = typeof options === 'number' ? { family: options, all: false } : options
    const family = requested.family === 'IPv4' ? 4 : requested.family === 'IPv6' ? 6 : requested.family
    const usable = family ? addresses.filter(address => address.family === family) : addresses
    const first = usable[0]
    if (!first) { callback(new Error('No validated address for the requested family'), '', 0); return }
    if (requested.all) callback(null, usable)
    else callback(null, first.address, first.family)
  }
}

const SAFE_DOWNLOAD_KEYS = new Set(['downloadUrl', 'code', 'errcode', 'message', 'errmsg', 'requestid', 'result'])
const IMAGE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_IMAGE_REDIRECTS = 2

/** Upgrade only the initial signed HTTP URL on its default port. Redirects must already use HTTPS. */
function httpsImageUrl(value: string, base?: URL): URL {
  let url: URL
  try { url = new URL(value, base) } catch { throw new MediaError('DingTalk returned an unparseable image URL') }
  if (url.username || url.password) throw new MediaError('DingTalk returned an image URL with embedded credentials')
  if (!base && url.protocol === 'http:') {
    if (url.port !== '' && url.port !== '80') throw new MediaError('DingTalk returned an HTTP image URL with a non-80 port')
    url.port = ''
    url.protocol = 'https:'
  }
  if (url.protocol !== 'https:') throw new MediaError('DingTalk returned an unsupported image URL protocol')
  return url
}

async function imageBytes(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new MediaError(`DingTalk image fetch failed with HTTP ${response.status}`)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new MediaError('DingTalk image has no body')
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    if (Number(response.headers.get('content-length')) > limit) throw new MediaError('DingTalk image byte limit exceeded')
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > limit) throw new MediaError('DingTalk image byte limit exceeded')
      chunks.push(chunk.value)
    }
    return Buffer.concat(chunks, bytes)
  } finally { await reader.cancel().catch(() => {}) }
}

async function downloadPicture(attachments: SourceAttachments, authenticate: DingtalkAuth, robotCode: string, picture: DingtalkPicture,
  index: number, limit: number, lookup: DingtalkLookup, signal?: AbortSignal): Promise<StoredImageRef> {
  const expiresAt = performance.now() + TIMEOUT_MS
  const timeout = deadline(signal)
  const result = await authenticate(token => dingtalkRequest('robot/messageFiles/download', { robotCode, downloadCode: picture.downloadCode }, token, timeout), timeout)
  const downloadUrl = (result as { downloadUrl?: unknown } | null)?.downloadUrl
  if (typeof downloadUrl !== 'string' || !downloadUrl.trim()) {
    const keys = Object.keys(result !== null && typeof result === 'object' ? result : {})
    const safeKeys = keys.filter(key => SAFE_DOWNLOAD_KEYS.has(key))
    throw new MediaError(`DingTalk returned no image download URL (empty=${downloadUrl === ''}, keys=${safeKeys.join(',') || 'none'}, otherKeys=${keys.length - safeKeys.length})`)
  }
  let url = httpsImageUrl(downloadUrl)
  let data: Uint8Array, declared: string | undefined
  for (let redirects = 0; ; redirects++) {
    const addresses = await publicDownloadAddresses(url, lookup, expiresAt - performance.now(), timeout)
    timeout.throwIfAborted()
    // Every hop has its own validated IPs and TLS connection, without forwarding the OAuth token.
    const dispatcher = new Agent({ connect: { lookup: pinnedLookup(addresses), rejectUnauthorized: true } })
    try {
      const init = { signal: timeout, redirect: 'manual' as const, credentials: 'omit' as const, dispatcher }
      const response = await fetch(url, init)
      const location = response.headers.get('location')
      if (IMAGE_REDIRECT_STATUSES.has(response.status) && location) {
        await response.body?.cancel().catch(() => {})
        if (redirects >= MAX_IMAGE_REDIRECTS) throw new MediaError('DingTalk image redirect limit exceeded')
        url = httpsImageUrl(location, url)
        continue
      }
      data = await imageBytes(response, limit)
      declared = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      break
    } finally { await dispatcher.destroy().catch(() => {}) }
  }
  const mediaType = sniffImage(data)
  if (declared === 'image/jpg') declared = 'image/jpeg'
  if (!mediaType || declared && !['application/octet-stream', 'binary/octet-stream', mediaType].includes(declared)) throw new MediaError('DingTalk image format is invalid or unsupported')
  timeout.throwIfAborted()
  const name = `dingtalk-${picture.source}-${index + 1}.${IMAGE_EXTENSIONS[mediaType]}`
  const stored = await attachments.saveImage({ data, mediaType, name }).catch(() => { throw new MediaError('DingTalk image could not be stored') })
  if (!isAttachmentId(stored.id)) throw new MediaError('DingTalk image could not be stored')
  return { id: stored.id, mediaType, name, bytes: data.byteLength, source: picture.source }
}

/** Preserve the position of each picture, including individual failures, across body and quoted message. */
export async function downloadDingtalkPictures(attachments: SourceAttachments | undefined, account: DingtalkAccount | undefined,
  robotCode: string, pictures: readonly DingtalkPicture[], signal?: AbortSignal, lookup: DingtalkLookup = dns.lookup): Promise<PictureResult[]> {
  let authenticate: DingtalkAuth | undefined, tokenError = 'DingTalk image reading is unavailable'
  if (attachments && account && pictures.slice(0, MAX_IMAGES).some(picture => picture.downloadCode)) {
    try { authenticate = dingtalkAuth(account, await dingtalkAccessToken(account, signal)) }
    catch (error) { tokenError = errorText(error) }
  }
  const results: PictureResult[] = []
  let remaining = attachments?.imageLimits.maxMessageImageBytes ?? 0
  for (const [index, picture] of pictures.entries()) {
    if (index >= MAX_IMAGES) { results.push({ error: 'DingTalk image count limit exceeded' }); continue }
    if (!picture.downloadCode) { results.push({ error: 'DingTalk image download code is missing' }); continue }
    if (!attachments || !authenticate) { results.push({ error: tokenError }); continue }
    const limit = Math.min(MAX_IMAGE_BYTES, attachments.imageLimits.maxImageBytes, remaining)
    if (limit <= 0) { results.push({ error: 'DingTalk message image byte limit exceeded' }); continue }
    try {
      const image = await downloadPicture(attachments, authenticate, robotCode, picture, index, limit, lookup, signal)
      remaining -= image.bytes
      results.push({ image })
    } catch (error) {
      const reason = errorText(error)
      console.warn('DingTalk image download failed', { reason, code: safeCauseCode(error) })
      results.push({ error: reason })
    }
  }
  return results
}
