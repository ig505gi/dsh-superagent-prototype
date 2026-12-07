/** A Magpie launcher is used only by an instance that explicitly installs it. */
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { Store } from '../src/app/store.ts'
import { assessorProfile, executorProfile, managedFixture, type ManagedFixture } from './fixtures/paseo-runtime.ts'
import { CHAT, MEMBER } from './fixtures/host.ts'

let fixture: ManagedFixture | undefined
const saved = { ...assessorProfile }
afterEach(async () => {
  await fixture?.close()
  fixture = undefined
  Object.assign(assessorProfile, saved)
  vi.restoreAllMocks()
})

async function instance(option: 'installed' | 'absent' | 'not-executable' | 'not-private' | 'symlink' | 'symlink-directory') {
  const root = mkdtempSync(join(tmpdir(), 'router-magpie-optin-'))
  const directory = join(root, 'managed-orchestration', 'codex-magpie-bin')
  if (option !== 'absent') {
    if (option === 'symlink-directory') {
      mkdirSync(dirname(directory), { recursive: true, mode: 0o700 })
      const outside = join(root, 'other-bin')
      mkdirSync(outside, { mode: 0o700 })
      writeFileSync(join(outside, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      symlinkSync(outside, directory)
    } else mkdirSync(directory, { recursive: true, mode: 0o700 })
    const launcher = join(directory, 'codex')
    if (option === 'symlink-directory') {
      // The symlink target already contains a regular executable.
    } else if (option === 'symlink') {
      const external = join(root, 'other-codex')
      writeFileSync(external, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      symlinkSync(external, launcher)
    } else {
      writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      if (option === 'not-executable') chmodSync(launcher, 0o600)
      if (option === 'not-private') chmodSync(launcher, 0o755)
    }
  }
  const seed = new Store(join(root, 'orchestrator.sqlite'))
  seed.saveSettings(SettingsSchema.parse({ ...seed.settings(), eval: { mode: 'auto', model: assessorProfile }, executor: { model: executorProfile },
    policy: { sources: { feishu: { allowed: [{ id: MEMBER }], syncChat: CHAT }, github: { allowed: [{ id: 'alice' }] } } } }))
  seed.close()
  return managedFixture({}, root)
}

function mainPath(f: ManagedFixture) {
  const binding = f.adapter.binding(f.runtime.masterId)
  const created = f.daemon.creates.find(item => item.agentId === binding.agentId)!
  return { binding, directories: created.env!.PATH!.split(delimiter) }
}

it('separates two instances of the same model when only one installs the launcher', async () => {
  Object.assign(assessorProfile, { provider: 'codex', model: 'qoder-cn/dfmodel' })
  fixture = await instance('installed')
  const { binding, directories } = mainPath(fixture)
  expect(directories[0]).toBe(join(fixture.root, 'managed-orchestration', 'codex-magpie-bin'))
  expect(directories[1]).toBe(join(dirname(binding.file), 'bin'))
  const { owner } = await fixture.acceptedTicket()
  const worker = fixture.adapter.binding(owner)
  const createdWorker = fixture.daemon.creates.find(item => item.agentId === worker.agentId)!
  expect(createdWorker.env!.PATH!.split(delimiter)[0]).toBe(join(dirname(worker.file), 'bin'))
  await fixture.close()
  fixture = await instance('absent')
  const other = mainPath(fixture)
  expect(other.directories[0]).toBe(join(dirname(other.binding.file), 'bin'))
})

it.each(['absent', 'not-executable', 'not-private', 'symlink', 'symlink-directory'] as const)('ignores a launcher that is %s', async option => {
  Object.assign(assessorProfile, { provider: 'codex', model: 'qoder-cn/dfmodel' })
  fixture = await instance(option)
  const { binding, directories } = mainPath(fixture)
  expect(directories[0]).toBe(join(dirname(binding.file), 'bin'))
})

it.each([
  { provider: 'codex', model: 'gpt-6.1-terra' },
  { provider: 'pi', model: 'qoder-cn/dfmodel' },
])('keeps nonmatching profiles on their original PATH: $provider/$model', async profile => {
  Object.assign(assessorProfile, profile)
  fixture = await instance('installed')
  const { binding, directories } = mainPath(fixture)
  expect(directories[0]).toBe(join(dirname(binding.file), 'bin'))
})
