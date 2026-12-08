/** Shell entry point for the capability-bound Superagent tool gateway. */
import { chmod, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { isImageMediaType } from '../core/model.ts'
import { IMAGE_EXTENSIONS } from '../infra/image.ts'
import { isPathWithin } from '../infra/paths.ts'

const usage = "Usage: superagent-tool list | superagent-tool call <tool_name> '<json>' | superagent-tool call <tool_name> --stdin"

async function stdin(): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > 2_000_000) throw new Error('Tool arguments exceed the input limit')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

interface ToolResult {
  error?: string; isError?: boolean
  content?: ({ type?: string; text?: string; data?: unknown; mimeType?: unknown } & Record<string, unknown>)[]
}

async function imageDirectory(): Promise<string | undefined> {
  const cwd = resolve(process.cwd()), cwdReal = await realpath(cwd).catch(() => undefined)
  if (!cwdReal) return undefined
  const outside = (path: string) => !isPathWithin(cwd, path) && !isPathWithin(cwdReal, path)
  for (const temporary of new Set([tmpdir(), '/tmp'])) {
    if (!isAbsolute(temporary) || !outside(resolve(temporary))) continue
    try {
      const root = await realpath(temporary)
      if (!outside(root)) continue
      const directory = await mkdtemp(join(root, 'superagent-images-'))
      const actual = await realpath(directory)
      if (!outside(actual) || !isPathWithin(root, actual)) continue
      await chmod(actual, 0o700)
      return actual
    } catch { /* Try the next system temporary directory. */ }
  }
}

/** Tool HTTP responses retain their image blocks. The shell caller gets a private local file instead of base64 output. */
async function localizeImages(result: ToolResult): Promise<ToolResult> {
  if (!result.content?.some(part => part.type === 'image')) return result
  const directory = await imageDirectory()
  const content = []
  for (const [index, block] of result.content.entries()) {
    if (block.type !== 'image') { content.push(block); continue }
    if (!isImageMediaType(block.mimeType) || typeof block.data !== 'string') throw new Error('The tool returned an unsupported image block')
    const { data, local_image_path: _previous, ...safe } = block
    if (!directory) {
      content.push({ ...safe, data: '[image not saved: no safe temporary directory outside the current workspace]' })
      continue
    }
    const path = join(directory, `image-${index + 1}.${IMAGE_EXTENSIONS[block.mimeType]}`)
    await writeFile(path, Buffer.from(data, 'base64'), { mode: 0o600, flag: 'wx' })
    await chmod(path, 0o600)
    content.push({ ...safe, data: '[stored in local_image_path]', local_image_path: path })
  }
  return { ...result, content }
}

async function run(): Promise<void> {
  const [command, name, input, ...rest] = process.argv.slice(2)
  if (command === '--help' && !name) { console.log(usage); return }
  const listing = command === 'list' && name === undefined
  const calling = command === 'call' && !!name && input !== undefined && !rest.length
  if (!listing && !calling) throw new Error(usage)
  let args: unknown
  if (calling) {
    const json = input === '--stdin' ? await stdin() : input
    try { args = JSON.parse(json) }
    catch { throw new Error('Tool arguments must be valid JSON') }
  }
  const file = process.env.SUPERAGENT_CONTROL_FILE
  if (!file) throw new Error('SUPERAGENT_CONTROL_FILE is missing from this session')
  let endpoint: URL, capability: string
  try {
    const control = JSON.parse(await readFile(file, 'utf8')) as { endpoint: string; capability: string }
    endpoint = new URL(control.endpoint)
    capability = control.capability
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password
      || typeof capability !== 'string' || !/^[a-f0-9]{64}$/.test(capability)) throw new Error()
  } catch { throw new Error('The session control file is unreadable or invalid') }
  const response = await fetch(new URL(listing ? '/tools' : '/tool', endpoint), {
    method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + capability, 'content-type': 'application/json' },
    body: JSON.stringify(listing ? {} : { name, args }),
  }).catch(() => { throw new Error('Could not reach the local Superagent tool gateway') })
  const result = await response.json() as ToolResult
  if (!response.ok) throw new Error(result.error ?? 'The Superagent gateway refused the request (HTTP ' + response.status + ')')
  console.log(JSON.stringify(await localizeImages(result), null, 2))
  if (result.isError) throw new Error(result.content?.find(part => part.text)?.text ?? 'Superagent tool failed')
}

void run().catch(error => {
  console.error(error instanceof Error ? error.message : 'Superagent tool failed')
  process.exitCode = 1
})
