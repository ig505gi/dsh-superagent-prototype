import { constants } from 'node:fs'
import * as filesystem from 'node:fs/promises'
import { mkdir, rename, symlink, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { latestReport, type StoredImageRef } from '../src/core/index.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof filesystem>()
  return { ...actual, open: vi.fn(actual.open) }
})

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXGkAAAAASUVORK5CYII=', 'base64')
let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

async function workspace(id = '1') {
  const { ticket, sessionId } = await h.acceptedTicket(feishu(id, 'Fix the UI'))
  const cwd = ticket.execution!.directory
  await mkdir(join(cwd, 'evidence'), { recursive: true })
  const report = (screenshots: string[], extra: Record<string, unknown> = {}) =>
    h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Checked the UI', screenshots, ...extra })
  const current = () => latestReport(h.runtime.store.tickets.get(ticket.id)!)
  return { ticket, sessionId, cwd, report, current }
}

it('stores only the validated references, relays the images natively, and scopes report reads to the owning ticket', async () => {
  const { ticket, sessionId, cwd, report, current } = await workspace()
  const other = await workspace('2')
  const paths = Array.from({ length: 6 }, (_, i) => `evidence/${i}.png`)
  await Promise.all(paths.map(path => writeFile(join(cwd, path), png)))
  await report(paths, { human_action: 'Which layout?' })
  await h.runtime.idle()
  const refs = current()!.attachments!
  expect(refs).toHaveLength(6)
  expect(refs.map(ref => ref.name)).toEqual(paths.map(path => path.split('/').at(-1)))
  expect(refs.every(ref => ref.bytes === png.length && ref.mediaType === 'image/png')).toBe(true)
  const metadata = refs.map(ref => ({ attachment_id: ref.id, media_type: ref.mediaType, name: ref.name, bytes: ref.bytes,
    read: `ticket/${ticket.id}/attachment/${ref.id}` }))
  const relay = h.relays(h.runtime.masterId).find(item => item.kind === 'worker_attention')
  expect(relay).toMatchObject({ attachments: metadata })
  expect(JSON.stringify(relay)).not.toContain(cwd)
  expect(JSON.stringify(current())).not.toContain(cwd)
  const native = h.agents.get(h.runtime.masterId)!.inbox.nextStep.find(message =>
    message.content.some(block => block.type === 'text' && block.text.includes('"kind":"worker_attention"')))!
  expect(native.content.filter(block => block.type === 'image')).toEqual(refs.slice(0, 4).map(({ id, mediaType, name }) => ({
    type: 'image', attachment: { id, mediaType, name },
  })))
  const read = (session: string, resource: string) => h.runTool(session, 'orchestrator_read', { resource })
  for (const session of [h.runtime.masterId, sessionId]) {
    expect(await read(session, `ticket/${ticket.id}`)).toMatchObject({
      attachments: metadata, assignments: { items: [expect.objectContaining({ report: expect.objectContaining({ attachments: metadata }) })] },
    })
    const { id, mediaType, name, bytes } = refs[5]!
    expect(await read(session, metadata[5]!.read)).toEqual({ attachment_id: id, media_type: mediaType, name, bytes, image: { id, mediaType, name } })
    await expect(read(session, `ticket/${ticket.id}/attachment/ffffffff`)).rejects.toMatchObject({ code: 'unknownAttachment' })
  }
  await expect(read(other.sessionId, metadata[0]!.read)).rejects.toThrow('does not belong to this worker')
  expect(await h.attachments.read(refs[5]!.id)).toEqual(png)
  expect(await report(paths.slice(0, 1), { state: 'ready', human_action: null })).toMatchObject({ reported: true, notification: 'orchestrator' })
  await h.runtime.idle()
  expect(h.relays(h.runtime.masterId).find(item => item.kind === 'worker_report' && item.state === 'ready')).toMatchObject({
    attachments: [expect.objectContaining({ attachment_id: current()!.attachments![0]!.id })],
  })
})

it('rejects the entire batch before saving any image or altering a previous report', async () => {
  const { cwd, report, current, ticket } = await workspace()
  const valid = 'evidence/valid.png'
  await writeFile(join(cwd, valid), png)
  await report([valid])
  await h.runtime.idle()
  const previous = h.runtime.store.tickets.get(ticket.id), calls = vi.mocked(h.attachments.saveImage).mock.calls.length
  const outside = join(h.directory, 'outside.png')
  await writeFile(outside, png)
  await symlink(outside, join(cwd, 'escape.png'))
  await writeFile(join(cwd, 'not-image.png'), 'This is not an image')
  const oversized = Buffer.alloc(10_000_001); png.copy(oversized)
  await writeFile(join(cwd, 'oversized.png'), oversized)
  const large = Buffer.alloc(7_000_000); png.copy(large)
  await Promise.all(['large-a', 'large-b', 'large-c'].map(name => writeFile(join(cwd, name), large)))
  for (const invalid of [
    [valid, join(cwd, valid)], [valid, 'evidence/../evidence/valid.png'], [valid, '../outside.png'], [valid, 'C:\\evidence.png'],
    [valid, 'escape.png'], [valid, 'not-image.png'], [valid, 'missing.png'], [valid, 'evidence'],
    [valid, 'oversized.png'], [valid, 'large-a', 'large-b', 'large-c'], Array(7).fill(valid),
  ]) {
    await expect(report(invalid, { state: 'ready', summary: 'Invalid batch' })).rejects.toThrow()
    expect(h.runtime.store.tickets.get(ticket.id)).toEqual(previous)
    expect(h.attachments.saveImage).toHaveBeenCalledTimes(calls)
  }
  expect(current()?.attachments).toHaveLength(1)
  expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'worker_report')).toHaveLength(1)
})

it('uses image magic, handles a storage failure atomically, and respects the total native preview quota', async () => {
  const { cwd, report, current } = await workspace()
  const sizes = [4_000_001, 4_000_000, 4_000_000, png.length]
  const files = sizes.map((_, i) => `evidence/${i}.capture`)
  await Promise.all(sizes.map((size, i) => {
    const data = Buffer.alloc(size); png.copy(data)
    return writeFile(join(cwd, files[i]!), data)
  }))
  vi.mocked(h.attachments.saveImage).mockRejectedValueOnce(new Error('synthetic disk error'))
  await expect(report(files)).rejects.toThrow('Screenshot could not be stored')
  expect(current()).toBeUndefined()
  await report(files, { state: 'blocked' })
  await h.runtime.idle()
  const refs = current()!.attachments as StoredImageRef[]
  expect(refs.map(ref => [ref.mediaType, ref.bytes])).toEqual(sizes.map(size => ['image/png', size]))
  const native = h.agents.get(h.runtime.masterId)!.inbox.nextStep.find(message =>
    message.content.some(block => block.type === 'text' && block.text.includes('"kind":"worker_report"')))!
  expect(native.content.filter(block => block.type === 'image').map(block => block.attachment.id)).toEqual([refs[1]!.id, refs[2]!.id])
  expect(JSON.stringify(native.content[0])).toContain(`/attachment/${refs[0]!.id}`)
  expect(JSON.stringify(native.content[0])).toContain(`/attachment/${refs[3]!.id}`)
})

it('rejects symlink directories in screenshot paths whether they point inside or outside the workspace', async () => {
  const { cwd, report, current } = await workspace()
  await writeFile(join(cwd, 'evidence', 'capture.png'), png)
  const outside = join(h.directory, 'outside-evidence')
  await mkdir(outside)
  await writeFile(join(outside, 'capture.png'), png)
  await symlink(join(cwd, 'evidence'), join(cwd, 'linked-evidence'))
  await symlink(outside, join(cwd, 'evidence', 'linked-outside'))
  const open = vi.mocked(filesystem.open).mockClear()
  for (const path of ['linked-evidence/capture.png', 'evidence/linked-outside/capture.png']) {
    await expect(report([path])).rejects.toThrow('symbolic link')
    expect(current()).toBeUndefined()
    expect(h.attachments.saveImage).not.toHaveBeenCalled()
  }
  // Only the workspace directory may have been opened.
  expect(open.mock.calls.filter(([, flags]) => !(Number(flags) & constants.O_DIRECTORY))).toHaveLength(0)
})

it.each(['parent directory', 'parent directory inside workspace', 'workspace root', 'target inode'])('rejects a screenshot path changed between validation and reading (%s)', async changed => {
  const { cwd, report, current } = await workspace()
  const path = join(cwd, 'evidence', 'capture.png')
  await writeFile(path, png)
  const outside = join(h.directory, 'outside-evidence')
  await mkdir(outside)
  await writeFile(join(outside, 'capture.png'), png)
  const originalOpen = (await vi.importActual<typeof filesystem>('node:fs/promises')).open
  let rootHandle: FileHandle | undefined, handle: FileHandle | undefined
  const open = vi.mocked(filesystem.open).mockClear().mockImplementationOnce(async (name, flags, mode) => {
    expect(Number(flags) & constants.O_DIRECTORY).toBe(constants.O_DIRECTORY)
    rootHandle = await originalOpen(name, flags, mode)
    vi.spyOn(rootHandle, 'close')
    return rootHandle
  }).mockImplementationOnce(async (name, flags, mode) => {
    expect(Number(flags) & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW)
    if (changed === 'parent directory' || changed === 'parent directory inside workspace') {
      const previous = join(cwd, 'previous-evidence')
      await rename(join(cwd, 'evidence'), previous)
      await symlink(changed === 'parent directory' ? outside : previous, join(cwd, 'evidence'))
    }
    if (changed === 'workspace root') {
      await rename(cwd, `${cwd}-previous`)
      await mkdir(join(cwd, 'evidence'), { recursive: true })
      await writeFile(path, png)
    }
    handle = await originalOpen(name, flags, mode)
    vi.spyOn(handle, 'readFile')
    vi.spyOn(handle, 'close')
    if (changed === 'target inode') {
      await rename(path, join(cwd, 'evidence', 'previous.png'))
      await writeFile(path, png)
    }
    return handle
  })
  try {
    await expect(report(['evidence/capture.png'])).rejects.toThrow('Screenshot changed while opening it')
    expect(open).toHaveBeenCalledTimes(2)
    expect(handle!.readFile).not.toHaveBeenCalled()
    expect(handle!.close).toHaveBeenCalledOnce()
    expect(rootHandle!.close).toHaveBeenCalledOnce()
    expect(h.attachments.saveImage).not.toHaveBeenCalled()
    expect(current()).toBeUndefined()
  } finally { open.mockReset().mockImplementation(originalOpen) }
})

it('rejects a screenshot whose path changes during the handle read', async () => {
  const { cwd, report, current } = await workspace()
  const path = join(cwd, 'evidence', 'capture.png')
  await writeFile(path, png)
  const originalOpen = (await vi.importActual<typeof filesystem>('node:fs/promises')).open
  let handle: FileHandle | undefined
  const open = vi.mocked(filesystem.open).mockClear().mockImplementationOnce(originalOpen).mockImplementationOnce(async (name, flags, mode) => {
    handle = await originalOpen(name, flags, mode)
    const originalRead = handle.readFile.bind(handle)
    vi.spyOn(handle, 'readFile').mockImplementationOnce(async () => {
      await rename(path, join(cwd, 'evidence', 'previous.png'))
      await writeFile(path, 'Different file')
      return originalRead()
    })
    vi.spyOn(handle, 'close')
    return handle
  })
  try {
    await expect(report(['evidence/capture.png'])).rejects.toThrow('Screenshot changed while opening it')
    expect(handle!.readFile).toHaveBeenCalledOnce()
    expect(handle!.close).toHaveBeenCalledOnce()
    expect(h.attachments.saveImage).not.toHaveBeenCalled()
    expect(current()).toBeUndefined()
  } finally { open.mockReset().mockImplementation(originalOpen) }
})

it('retires only this report’s new images after a later save or report validation fails', async () => {
  const { cwd, report, current, ticket } = await workspace()
  const paths = ['evidence/first.png', 'evidence/second.png']
  await Promise.all(paths.map(path => writeFile(join(cwd, path), png)))
  await report([paths[0]!])
  await h.runtime.idle()
  const previous = h.runtime.store.tickets.get(ticket.id), oldId = current()!.attachments![0]!.id
  const save = vi.mocked(h.attachments.saveImage), implementation = save.getMockImplementation()!
  let newId: string | undefined
  save.mockImplementationOnce(async input => { const image = await implementation(input); newId = image.id; return image })
    .mockRejectedValueOnce(new Error('synthetic second write failure'))
  await expect(report(paths)).rejects.toThrow('Screenshot could not be stored')
  expect(h.attachments.retireImage).toHaveBeenCalledWith(newId)
  expect(h.attachments.has(newId!)).toBe(false)
  expect(h.attachments.has(oldId)).toBe(true)
  expect(h.runtime.store.tickets.get(ticket.id)).toEqual(previous)

  save.mockImplementationOnce(async input => { const image = await implementation(input); newId = image.id; return image })
  await expect(report([paths[0]!], { state: 'ready', human_action: 'Invalid combined report' })).rejects.toMatchObject({ code: 'questionWithResult' })
  expect(h.attachments.retireImage).toHaveBeenCalledWith(newId)
  expect(h.attachments.has(newId!)).toBe(false)
  expect(h.attachments.has(oldId)).toBe(true)
  expect(h.runtime.store.tickets.get(ticket.id)).toEqual(previous)
})

it('saves an explicitly named after-only image, shares it with duplicate screenshots, and never infers an after image', async () => {
  const { cwd, report, current, sessionId } = await workspace()
  const after = 'evidence/after.png', before = 'evidence/before.png'
  await Promise.all([after, before].map(path => writeFile(join(cwd, path), png)))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'After only', after_screenshot: after })
  expect(current()!.afterAttachment).toEqual(current()!.attachments?.[0])
  expect(current()!.attachments).toHaveLength(1)
  const calls = vi.mocked(h.attachments.saveImage).mock.calls.length
  await report([after, before, after], { after_screenshot: after })
  expect(current()!.attachments).toHaveLength(2)
  expect(current()!.afterAttachment).toEqual(current()!.attachments?.[0])
  expect(current()!.afterAttachment).not.toEqual(current()!.attachments?.[1])
  expect(h.attachments.saveImage).toHaveBeenCalledTimes(calls + 2)
  await report([before, after])
  expect(current()!.attachments).toHaveLength(2)
  expect(current()!.afterAttachment).toBeUndefined()
})

it('rejects an invalid after_screenshot through the same path, format and combined batch checks', async () => {
  const { cwd, report, current, ticket } = await workspace()
  const valid = 'evidence/valid.png', outside = join(h.directory, 'outside.png')
  await writeFile(join(cwd, valid), png)
  await writeFile(outside, png)
  await symlink(outside, join(cwd, 'linked.png'))
  await symlink(h.directory, join(cwd, 'linked-dir'))
  await writeFile(join(cwd, 'invalid.png'), 'invalid')
  const oversized = Buffer.alloc(10_000_001); png.copy(oversized)
  await writeFile(join(cwd, 'oversized.png'), oversized)
  await report([valid], { after_screenshot: valid })
  const previous = h.runtime.store.tickets.get(ticket.id), calls = vi.mocked(h.attachments.saveImage).mock.calls.length
  for (const path of [outside, '../outside.png', 'linked.png', 'linked-dir/outside.png', 'invalid.png', 'oversized.png', 'missing.png']) {
    await expect(report([valid], { after_screenshot: path })).rejects.toThrow()
    expect(h.runtime.store.tickets.get(ticket.id)).toEqual(previous)
  }
  const paths = Array.from({ length: 6 }, (_, i) => `evidence/${i}.png`)
  await Promise.all(paths.map(path => writeFile(join(cwd, path), png)))
  await expect(report(paths, { after_screenshot: valid })).rejects.toThrow()
  expect(h.attachments.saveImage).toHaveBeenCalledTimes(calls)
  expect(current()!.afterAttachment).toEqual(current()!.attachments?.[0])
})
