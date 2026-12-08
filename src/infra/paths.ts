/** Resolves packaged asset paths from either the source tree or the compiled lib/ output. */
import { existsSync, readFileSync, realpathSync, type BigIntStats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

let cached: string | undefined
export function packageRoot(): string {
  if (cached) return cached
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth++) {
    const manifest = join(directory, 'package.json')
    if (existsSync(manifest)) {
      try { if ((JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name === 'dsh-superagent') return cached = directory }
      catch { /* A foreign package.json on the way up is not this package. */ }
    }
    directory = dirname(directory)
  }
  throw new Error('dsh-superagent package root not found')
}
export const packagePath = (...parts: string[]): string => join(packageRoot(), ...parts)

/** Resolve symlinks before checking that a path belongs to the specified directory. */
export async function realpathWithin(directory: string, path: string): Promise<string> {
  const [root, target] = await Promise.all([realpath(directory), realpath(resolve(directory, path))])
  return within(root, target)
}
export function realpathWithinSync(directory: string, path: string): string {
  return within(realpathSync(directory), realpathSync(resolve(directory, path)))
}
function within(root: string, target: string): string {
  if (!isPathWithin(root, target)) throw new Error('Path is outside its allowed directory')
  return target
}

/** Includes the root itself. Call with canonical paths when symlinks matter. */
export function isPathWithin(root: string, target: string): boolean {
  const fromRoot = relative(root, target)
  return fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)
}

/** Inspect a contained path only after checking that every parent below the root is a real directory. */
export async function lstatWithinRealDirectories(root: string, target: string): Promise<BigIntStats> {
  within(root, target)
  let directory = root
  for (const segment of relative(root, target).split(sep).slice(0, -1)) {
    directory = join(directory, segment)
    if (!(await lstat(directory)).isDirectory()) throw new Error('Path has a non-directory or symbolic-link parent')
  }
  return lstat(target, { bigint: true })
}
