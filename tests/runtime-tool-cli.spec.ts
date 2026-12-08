import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, extname, join, relative } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { dingtalkTrigger } from '../src/sources/dingtalk.ts'
import { managedFixture, type ManagedFixture } from './fixtures/paseo-runtime.ts'
import { trashSync } from './fixtures/trash.ts'

let fixture: ManagedFixture | undefined
afterEach(async () => {
  if (fixture) { await fixture.close(); trashSync(fixture.root); fixture = undefined }
  vi.restoreAllMocks()
})

function cli(env: Record<string, string | undefined>, args: string[], input = '', cwd?: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('superagent-tool', args, { env, cwd })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    child.on('error', reject).on('close', code => { resolve({ code, stdout, stderr }) })
    child.stdin.end(input)
  })
}

it('runs the executable at the front of the session PATH and returns complete resource content through both argument forms', async () => {
  const f = fixture = await managedFixture()
  const owner = f.runtime.masterId, binding = f.adapter.binding(owner)
  const env = { ...process.env, ...f.daemon.creates[0]?.env }
  expect(env.PATH?.split(delimiter)[0]).toBe(join(dirname(binding.file), 'bin'))
  expect(env.SUPERAGENT_CONTROL_FILE).toBe(binding.file)
  const listing = await cli(env, ['list'])
  expect(listing.code).toBe(0)
  expect(JSON.parse(listing.stdout).tools).toContainEqual(expect.objectContaining({
    name: 'orchestrator_read', description: expect.any(String), parameters: expect.objectContaining({ type: 'object' }),
  }))
  const args = { resource: 'prompts/current' }
  const direct = await cli(env, ['call', 'orchestrator_read', JSON.stringify(args)])
  const piped = await cli(env, ['call', 'orchestrator_read', '--stdin'], JSON.stringify(args, null, 2))
  expect(direct.code).toBe(0)
  expect(piped).toEqual(direct)
  const result = JSON.parse(direct.stdout)
  expect(result.structuredContent.text).toEqual(expect.any(String))
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent)
})

it('returns nonzero for denied and invalid calls and refuses legacy routes and non-POST access', async () => {
  const f = fixture = await managedFixture()
  const owner = f.runtime.masterId, env = { ...process.env, ...f.daemon.creates[0]?.env }
  const denied = await cli(env, ['call', 'superagent_subagent', '{"prompt":"forbidden"}'])
  expect(denied).toMatchObject({ code: 1, stderr: expect.stringContaining('Unknown or unmanaged tool') })
  expect(JSON.parse(denied.stdout)).toMatchObject({ isError: true })
  expect(await cli(env, ['call', 'orchestrator_read', '--stdin'], '{invalid}')).toMatchObject({
    code: 1, stderr: expect.stringContaining('valid JSON'), stdout: '',
  })
  for (const route of ['before-model', 'request-offered', 'request-consumed', 'guard', 'user-shell']) {
    expect((await f.rpc(owner, route, {})).status).toBe(404)
  }
  expect((await f.rpc(owner, 'tools', {}, 'GET')).status).toBe(405)
})

it('localizes image blocks in a private system temp directory while the HTTP tool response still returns the image', async () => {
  const f = fixture = await managedFixture(), owner = f.runtime.masterId, env = { ...process.env, ...f.daemon.creates[0]?.env }
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXGkAAAAASUVORK5CYII='
  const { id, mediaType, name, bytes } = await f.adapter.context.attachments.saveImage({ data: Buffer.from(pixel, 'base64'), mediaType: 'image/png', name: 'pixel.png' })
  const trigger = dingtalkTrigger({ msgId: 'image', conversationId: 'group', conversationType: '2', senderStaffId: 'alice', robotCode: 'bot', createAt: Date.now(), text: { content: '[图片]' } }, undefined, [{ id, mediaType, name, bytes, source: 'message' }])
  f.runtime.store.triggers.save(trigger)
  const args = { resource: `trigger/${trigger.id}/image/${id}` }
  const http = await (await f.rpc(owner, 'tool', { name: 'orchestrator_read', args })).json() as { structuredContent: unknown; content: unknown[] }
  expect(http.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: pixel })
  const result = await cli(env, ['call', 'orchestrator_read', JSON.stringify(args)])
  expect(result.code).toBe(0)
  expect(result.stdout).not.toContain(pixel)
  const output = JSON.parse(result.stdout), block = output.content.find((part: { type: string }) => part.type === 'image')
  const file: string = block.local_image_path
  try {
    expect(block).toMatchObject({ type: 'image', mimeType: 'image/png', data: '[stored in local_image_path]', local_image_path: expect.any(String) })
    expect(output.structuredContent).toEqual(http.structuredContent)
    expect(output.content[0]).toEqual(http.content[0])
    expect(relative(await realpath(tmpdir()), await realpath(file))).toMatch(/^superagent-images-/)
    expect(extname(file)).toBe('.png')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(dirname(file))).mode & 0o777).toBe(0o700)
    expect(await readFile(file)).toEqual(Buffer.from(pixel, 'base64'))
    // The existing image tool can also read the explicit temporary path outside the session workspace.
    const native = await (await f.rpc(owner, 'tool', { name: 'superagent_image', args: { path: file } })).json() as { content: unknown[] }
    expect(native.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: pixel })
  } finally { trashSync(dirname(file)) }
})

it('rejects TMPDIR inside the workspace or resolving into it, and omits local paths when no safe temp directory exists', async () => {
  const f = fixture = await managedFixture(), env = { ...process.env, ...f.daemon.creates[0]?.env }
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC0lEQVR42mP8/x8AAwMCAO+aXGkAAAAASUVORK5CYII=', 'base64')
  const { id, mediaType, name, bytes } = await f.adapter.context.attachments.saveImage({ data: pixel, mediaType: 'image/png', name: 'pixel.png' })
  const trigger = dingtalkTrigger({ msgId: 'temp-image', conversationId: 'group', conversationType: '2', senderStaffId: 'alice', robotCode: 'bot', createAt: Date.now(), text: { content: '[图片]' } }, undefined, [{ id, mediaType, name, bytes }])
  f.runtime.store.triggers.save(trigger)
  const args = ['call', 'orchestrator_read', JSON.stringify({ resource: `trigger/${trigger.id}/image/${id}` })]
  const cwd = join(f.root, 'workspace'), child = join(cwd, 'temp'), alias = join(f.root, 'temp-alias')
  await mkdir(child, { recursive: true })
  await symlink(child, alias)
  for (const temporary of [cwd, child, alias]) {
    const result = await cli({ ...env, TMPDIR: temporary }, args, '', cwd)
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain(pixel.toString('base64'))
    const block = JSON.parse(result.stdout).content.find((part: { type: string }) => part.type === 'image')
    const path = block.local_image_path
    expect(path).toBeTruthy()
    try {
      expect(relative(await realpath('/tmp'), await realpath(path))).toMatch(/^superagent-images-/)
      expect(relative(await realpath(cwd), await realpath(path))).toMatch(/^\.\.\//)
      expect(await readFile(path)).toEqual(pixel)
    } finally { trashSync(dirname(path)) }
    expect(await readdir(cwd)).toEqual(['temp'])
    expect(await readdir(child)).toEqual([])
  }
  // '/' contains every prospective temporary directory, including the canonical /tmp fallback.
  const result = await cli({ ...env, TMPDIR: cwd }, args, '', '/')
  expect(result.code).toBe(0)
  expect(result.stdout).not.toContain(pixel.toString('base64'))
  const block = JSON.parse(result.stdout).content.find((part: { type: string }) => part.type === 'image')
  expect(block).toMatchObject({ data: '[image not saved: no safe temporary directory outside the current workspace]' })
  expect(block).not.toHaveProperty('local_image_path')
  expect(await readdir(cwd)).toEqual(['temp'])
  expect(await readdir(child)).toEqual([])
})
