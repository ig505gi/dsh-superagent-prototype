import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { composePrompt, defaultPrompts } from '../src/app/prompts.ts'
import { GIT_LOCATION } from '../src/infra/environment.ts'
import { trashSync } from './fixtures/trash.ts'

it('the dispatch prompt syncs only a clean checkout on main, and stops before pulling other branches', () => {
  const github = composePrompt(defaultPrompts('github'), 'orchestrator', undefined, undefined, 'github')
  const gitlab = composePrompt(defaultPrompts('gitlab'), 'orchestrator', undefined, undefined, 'gitlab')
  const script = github.match(/`(set -eu;[^`]+)`/)?.[1]
  expect(script).toBeTruthy()
  expect(gitlab).toContain(script!)
  expect(composePrompt(defaultPrompts(), 'worker')).not.toContain(script!)

  const root = mkdtempSync(join(tmpdir(), 'frontdesk-sync-'))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined, ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])) }
  writeFileSync(env.GIT_CONFIG_GLOBAL, '')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const run = (checkout: string) => spawnSync('sh', ['-c', script!], { encoding: 'utf8', env: { ...env, checkout } })
  const commit = (cwd: string, name: string) => {
    writeFileSync(join(cwd, name), `${name}\n`)
    git(cwd, 'add', name)
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', name)
    return git(cwd, 'rev-parse', 'HEAD')
  }
  try {
    const remote = join(root, 'remote.git'), source = join(root, 'source')
    mkdirSync(source)
    git(root, 'init', '--bare', remote)
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    git(source, 'init')
    git(source, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    const initial = commit(source, 'initial.txt')
    git(source, 'remote', 'add', 'origin', remote)
    git(source, 'push', 'origin', 'main')

    const checkouts = ['clean', 'develop', 'dirty', 'detached', 'diverged'].map(name => {
      const path = join(root, name)
      git(root, 'clone', '--quiet', remote, path)
      return path
    })
    const [clean, develop, dirty, detached, diverged] = checkouts as [string, string, string, string, string]
    git(develop, 'checkout', '-b', 'develop')
    writeFileSync(join(dirty, 'untracked.txt'), 'local change')
    git(detached, 'checkout', '--detach', 'main')
    const local = commit(diverged, 'local.txt')
    const latest = commit(source, 'latest.txt')
    git(source, 'push', 'origin', 'main')

    for (const checkout of [develop, dirty, detached]) {
      const result = run(checkout)
      expect(result.status).not.toBe(0)
      expect(git(checkout, 'rev-parse', 'HEAD')).toBe(initial)
      // An early exit must occur before fetching or changing the remote tracking branch.
      expect(git(checkout, 'rev-parse', 'origin/main')).toBe(initial)
    }
    expect(git(develop, 'symbolic-ref', '--short', 'HEAD')).toBe('develop')
    expect(git(dirty, 'status', '--porcelain')).toBe('?? untracked.txt')

    expect(run(diverged).status).not.toBe(0)
    expect(git(diverged, 'rev-parse', 'HEAD')).toBe(local)

    const updated = run(clean)
    expect(updated.status).toBe(0)
    expect(git(clean, 'rev-parse', 'HEAD')).toBe(latest)
    expect(git(clean, 'status', '--porcelain')).toBe('')
    expect(updated.stdout.trim().endsWith('0\t0')).toBe(true)
  } finally { trashSync(root) }
})
