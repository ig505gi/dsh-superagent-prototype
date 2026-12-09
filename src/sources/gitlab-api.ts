/**
 * The GitLab REST calls a Source makes, as `glab api` invocations against the deployment's instance.
 *
 * `glab` addresses a project by its URL-encoded full path. Delivery gates read individual pages and pagination headers
 * explicitly for GitLab 9.0.2.
 */
import { z } from 'zod'
import { validItems, type Commands, type Tally } from '../infra/commands.ts'
import type { Deployment } from '../deployment.ts'

/** What a GitLab call needs from the deployment: the agent's CLI, its instance and the project path. */
export interface GitlabTarget { cli: string; host: string; project: string }
export const gitlabTarget = (deployment: Deployment): GitlabTarget =>
  ({ cli: deployment.forge.cli, host: deployment.forge.host, project: deployment.repository })
/** `glab` reads the host from the current git directory, which a ticket directory also is: name it on every call. */
export const scoped = (target: GitlabTarget, path: string): string => `projects/${encodeURIComponent(target.project)}${path ? `/${path}` : ''}`
/** Raw string fields and typed fields (such as a JSON Boolean), written `key=value`. */
export interface CallOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  fields?: readonly string[]
  typedFields?: readonly string[]
  paginate?: boolean
  include?: boolean
}
const argv = (target: GitlabTarget, path: string, options: CallOptions = {}): string[] => ['api', scoped(target, path), '--hostname', target.host,
  ...options.method ? ['-X', options.method] : [],
  ...(options.fields ?? []).flatMap(field => ['-f', field]),
  ...(options.typedFields ?? []).flatMap(field => ['-F', field]),
  ...options.include ? ['--include'] : [],
  ...options.paginate ? ['--paginate', '--output', 'json'] : []]
/** Runs one GitLab call and returns its raw output. */
export function call(commands: Pick<Commands, 'run'>, target: GitlabTarget, path: string, options?: CallOptions): Promise<string> {
  return commands.run(target.cli, argv(target, path, options))
}
/** Runs one call whose answer is a single JSON document: an endpoint, not a list. */
export async function get<T>(commands: Pick<Commands, 'run'>, target: GitlabTarget, schema: z.ZodType<T>, path: string, options: CallOptions = {}): Promise<T> {
  return schema.parse(JSON.parse(await call(commands, target, path, options)))
}
/**
 * Reads every page of a list, skipping records that fail validation.
 * @param tally - counts the skipped records, so a Source can report unreadable ones without failing the round.
 */
export async function list<T>(commands: Pick<Commands, 'run'>, target: GitlabTarget, item: z.ZodType<T>, path: string, options: CallOptions = {}, tally?: Tally): Promise<T[]> {
  const text = await call(commands, target, path, { ...options, paginate: true })
  // `glab --paginate --output json` prints one array; an empty answer means no records at all.
  const page = text.trim() ? JSON.parse(text) as unknown : []
  return validItems(item, Array.isArray(page) ? page : [page], tally)
}

/**
 * GitLab 9.0.2 lists pipelines, jobs, commit statuses and MR diff versions with pagination headers.
 * Delivery gates require complete lists, including pipeline discovery.
 */
export async function pages<T>(commands: Pick<Commands, 'run'>, target: GitlabTarget, item: z.ZodType<T>, path: string,
  { maxPages = 20 }: { maxPages?: number } = {}): Promise<T[]> {
  const items: T[] = [], schema = z.array(item)
  let page = 1, totalPages: number | undefined
  for (let read = 0; read < maxPages; read++) {
    const raw = await call(commands, target, `${path}?per_page=100&page=${page}`, { include: true })
    const split = raw.search(/\r?\n\r?\n/)
    if (split < 0) throw new Error('GitLab returned no HTTP headers for a paginated read')
    const headers = raw.slice(0, split), body = schema.parse(JSON.parse(raw.slice(split).trim()))
    items.push(...body)
    const next = /^x-next-page:[ \t]*([^\r\n]*)/im.exec(headers)?.[1]?.trim()
    const total = /^x-total-pages:[ \t]*([^\r\n]*)/im.exec(headers)?.[1]?.trim()
    if (total !== undefined) {
      const number = Number(total)
      if (!/^\d+$/.test(total) || !Number.isSafeInteger(number) || totalPages !== undefined && number !== totalPages
        || number < page && !(number === 0 && page === 1 && body.length === 0)) throw new Error('GitLab returned an invalid total page count')
      totalPages = number
    }
    if (next) {
      const number = Number(next)
      if (!/^\d+$/.test(next) || !Number.isSafeInteger(number) || number !== page + 1
        || totalPages !== undefined && number > totalPages) throw new Error('GitLab returned an invalid next page')
      page = number
    } else if (totalPages !== undefined && totalPages > page) {
      page++
    } else {
      if (next === undefined && totalPages === undefined && body.length >= 100) throw new Error('GitLab returned an incomplete pagination header')
      return items
    }
  }
  throw new Error(`GitLab ${path} exceeds the ${maxPages}-page limit`)
}
/** Writes one record and returns its JSON answer, which GitLab sends back for notes and status changes. */
export async function send<T>(commands: Pick<Commands, 'run'>, target: GitlabTarget, schema: z.ZodType<T>, path: string, options: CallOptions): Promise<T> {
  return schema.parse(JSON.parse(await call(commands, target, path, { ...options, method: options.method ?? 'POST' })))
}
