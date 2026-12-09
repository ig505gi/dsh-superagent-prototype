/** Validate a complete screenshot batch inside its worker's ticket workspace before storing references. */
import { constants, existsSync, type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, isAbsolute, resolve, win32 } from 'node:path'
import { isAttachmentId, UserError, type StoredImageRef } from '../core/index.ts'
import { sniffImage } from '../infra/image.ts'
import { isPathWithin, lstatWithinRealDirectories } from '../infra/paths.ts'
import type { SourceAttachments } from '../sources/kind.ts'

const MAX_SCREENSHOTS = 6, MAX_IMAGE_BYTES = 10_000_000, MAX_BATCH_BYTES = 20_000_000

interface ScreenshotRoot { cwd: string; real: string; info: BigIntStats; procFd: boolean }
const sameInode = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino

async function screenshotEntry(root: ScreenshotRoot, file: string): Promise<BigIntStats> {
  const entry = await lstatWithinRealDirectories(root.real, file)
  if (!entry.isFile()) throw new Error()
  const confirmed = await realpath(file)
  if (!isPathWithin(root.real, confirmed)) throw new Error()
  const target = await lstat(confirmed, { bigint: true }), directory = await lstat(root.real, { bigint: true })
  if (!target.isFile() || !sameInode(target, entry) || !directory.isDirectory() || !sameInode(directory, root.info)
    || await realpath(root.cwd) !== root.real) throw new Error()
  return entry
}

async function readScreenshot(root: ScreenshotRoot, path: string, limit: number, signal: AbortSignal) {
  if (!path || isAbsolute(path) || win32.isAbsolute(path) || /^[a-z]:/i.test(path) || path.split(/[\\/]/).includes('..')) {
    throw new Error('Screenshots must use relative paths inside the ticket workspace without ..')
  }
  const file = resolve(root.real, path)
  const initial = await screenshotEntry(root, file).catch(() => { throw new Error('Screenshot is missing or outside the ticket workspace, or uses a symbolic link') })
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new Error('Screenshot could not be opened inside the ticket workspace') })
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) throw new Error('A screenshot must be a regular file')
    if (info.size > limit) throw new Error('Screenshot exceeds the image or total report byte limit')
    // Check the opened inode and the workspace on both sides of the read. On Linux also check the kernel's handle path.
    const verify = async () => {
      try {
        if (!sameInode(initial, info) || root.procFd && !isPathWithin(root.real, await realpath(`/proc/self/fd/${handle.fd}`))
          || !sameInode(await screenshotEntry(root, file), info)) throw new Error()
      } catch { throw new Error('Screenshot changed while opening it or is outside the ticket workspace') }
    }
    await verify()
    signal.throwIfAborted()
    const data = await handle.readFile({ signal })
    await verify()
    if (data.byteLength > limit) throw new Error('Screenshot exceeds the image or total report byte limit')
    const mediaType = sniffImage(data)
    if (!mediaType) throw new Error('Screenshot is not a supported PNG, JPEG, GIF or WebP image')
    return { data, mediaType, name: basename(file).slice(0, 100) }
  } finally { await handle.close() }
}

export async function saveReportScreenshots(attachments: SourceAttachments | undefined, cwd: string, paths: readonly string[],
  signal: AbortSignal): Promise<StoredImageRef[]> {
  if (!paths.length) return []
  if (paths.length > MAX_SCREENSHOTS) throw new UserError('attachmentLimit', { limit: String(MAX_SCREENSHOTS) })
  if (!attachments) throw new Error('Screenshot attachment storage is unavailable')
  if (!cwd || !isAbsolute(cwd)) throw new Error('This ticket has no workspace directory for screenshots')
  const rootReal = await realpath(cwd)
  const rootHandle = await open(rootReal, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    .catch(() => { throw new Error('This ticket has no workspace directory for screenshots') })
  const images: Awaited<ReturnType<typeof readScreenshot>>[] = []
  try {
    const root: ScreenshotRoot = { cwd, real: rootReal, info: await rootHandle.stat({ bigint: true }), procFd: existsSync('/proc/self/fd') }
    if (!root.info.isDirectory()) throw new Error('This ticket has no workspace directory for screenshots')
    let remaining = Math.min(MAX_BATCH_BYTES, attachments.imageLimits.maxMessageImageBytes)
    const single = Math.min(MAX_IMAGE_BYTES, attachments.imageLimits.maxImageBytes)
    for (const path of new Set(paths)) {
      signal.throwIfAborted()
      const image = await readScreenshot(root, path, Math.min(single, remaining), signal)
      images.push(image); remaining -= image.data.byteLength
    }
  } finally { await rootHandle.close() }
  const saved: StoredImageRef[] = []
  // A failed path or format check above leaves storage and the previous Assignment.report untouched.
  try {
    for (const image of images) {
      signal.throwIfAborted()
      const stored = await attachments.saveImage(image).catch(() => { throw new Error('Screenshot could not be stored') })
      if (!isAttachmentId(stored.id)) throw new Error('Screenshot could not be stored')
      saved.push({ id: stored.id, mediaType: image.mediaType, name: image.name, bytes: image.data.byteLength })
    }
    signal.throwIfAborted()
    return saved
  } catch (error) {
    await retireReportScreenshots(attachments, saved)
    throw error
  }
}

/** An explicitly named after image is part of the same validated batch and shares its stored reference. */
export async function saveReportEvidence(storage: SourceAttachments | undefined, cwd: string, paths: readonly string[],
  afterPath: string | undefined, signal: AbortSignal): Promise<{ attachments: StoredImageRef[]; afterAttachment?: StoredImageRef }> {
  const batch = [...new Set(afterPath === undefined ? paths : [...paths, afterPath])]
  const attachments = await saveReportScreenshots(storage, cwd, batch, signal)
  const afterAttachment = afterPath === undefined ? undefined : attachments[batch.indexOf(afterPath)]
  return { attachments, afterAttachment }
}

/** Only the new, uncommitted images of this report may be retired on failure. */
export async function retireReportScreenshots(attachments: SourceAttachments | undefined, images: readonly StoredImageRef[]): Promise<void> {
  if (!attachments) return
  const results = await Promise.allSettled(images.map(image => attachments.retireImage(image.id)))
  if (results.some(result => result.status === 'rejected')) throw new Error('Uncommitted screenshot cleanup failed')
}

/** Model-facing report attachment metadata; the filesystem path never leaves storage. */
export function reportAttachmentReads(ticketId: string, images: readonly StoredImageRef[] = []) {
  return images.map(image => ({ attachment_id: image.id, media_type: image.mediaType, name: image.name, bytes: image.bytes,
    read: `ticket/${ticketId}/attachment/${image.id}` }))
}
