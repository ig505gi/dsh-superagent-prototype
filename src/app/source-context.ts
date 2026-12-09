/** Scoped runtime context exposed to each Source kind, isolating Sources from direct Store or Engine access. */
import type { EngineForSources, ReceiveResult, Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import type { Commands } from '../infra/commands.ts'
import type { SetupProblem } from '../setup.ts'
import type { SourceContext } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Outbox } from './outbox.ts'
import type { Store } from './store.ts'

export interface SourceContextDeps {
  readonly store: Pick<Store, 'atomic' | 'get' | 'set' | 'delete' | 'keys' | 'threads' | 'tickets' | 'triggers' | 'read' | 'receipts'>
  readonly outbox: Pick<Outbox, 'send'>
  readonly engine: Pick<EngineForSources, 'bindThread' | 'bindChannel' | 'threadClosed'>
  readonly commands: Commands
  readonly attachments?: SourceContext['attachments']
  readonly sources: SourceRegistry
  /** Throws when accessed before initial setup completes. */
  readonly deployment: Deployment
  readonly ready: Promise<void>
  configured(): boolean
  /** Setup problem whose `place` matches the Source kind receives it on `context.problem`. */
  readonly setupProblem?: SetupProblem | undefined
  /** Why setup found no Feishu bot even though the Feishu Source names a CLI. */
  readonly feishuProblem?: SetupProblem | undefined
  /** Hands a Trigger to the Engine and schedules the pass that assesses it. */
  receive(trigger: Trigger): ReceiveResult | Promise<ReceiveResult>
  mainRelay(id: string, text: string): void
  processingPaused(): boolean
}

/**
 * Builds the context for one Source kind. Health reports are restricted to entries declared by the kind and
 * bound to the active registration, becoming no-ops once unregistered.
 */
export function sourceContextOf(deps: SourceContextDeps, kind: { kind: string; health: readonly string[] }): SourceContext {
  const { store } = deps
  const health = deps.sources.healthEntries(kind.health)
  return {
    get deployment() { return deps.deployment },
    commands: deps.commands,
    attachments: deps.attachments,
    ready: deps.ready,
    configured: () => deps.configured(),
    get problem() { return [deps.feishuProblem, deps.setupProblem].find(problem => problem?.place === kind.kind) },
    config: <C extends Record<string, unknown>>(id: string) => {
      const instance = deps.sources.instance<C>(id)
      return instance?.enabled ? instance.config : undefined
    },
    receive: trigger => deps.receive(trigger),
    mainRelay: (id, text) => deps.mainRelay(id, text),
    processingPaused: () => deps.processingPaused(),
    atomic: work => store.atomic(work),
    state: {
      get: name => store.get(name),
      set: (name, value) => { if (value === undefined) store.delete(name); else store.set(name, value) },
      keys: prefix => store.keys(prefix),
    },
    threads: {
      get: key => store.threads.get(key),
      subscribed: source => store.read.subscribedThreads(source),
      describe: (key, description) => store.threads.describe(key, description),
      patch: (key, meta) => { store.threads.patchMeta(key, meta) },
    },
    tickets: {
      get: id => store.tickets.get(id),
      open: () => store.tickets.open(),
      bindChannel: (id, channel) => {
        if (channel.source !== kind.kind || !deps.sources.channelAllowed(channel)) throw new Error('A Source may bind only an allowed channel of its own')
        deps.engine.bindChannel(id, channel)
      },
      bindThread: (id, thread, own) => { deps.engine.bindThread(id, thread, own) },
      threadClosed: (thread, outcome, at) => { deps.engine.threadClosed(thread, outcome, at) },
    },
    triggers: {
      get: id => store.triggers.get(id), latest: thread => store.read.threadTriggers(thread, 1)[0],
      recentBySender: (trigger, limit) => trigger.source === kind.kind && trigger.channel
        ? store.read.recentBySender(kind.kind, trigger.channel.thread, trigger.actor.id, trigger.at, trigger.id, limit) : [],
      recentByChannel: (trigger, limit, offset) => trigger.source === kind.kind && trigger.channel
        ? store.read.recentByChannel(kind.kind, trigger.channel.thread, trigger.channel.address.robotCode ?? '', trigger.at, trigger.id, limit, offset) : [],
    },
    receipt: id => {
      const receipt = store.receipts.get(id)
      return receipt?.channel.source === kind.kind ? receipt : undefined
    },
    directAnswer: trigger => {
      if (trigger.source !== kind.kind) return undefined
      const answer = store.receipts.directAnswer(trigger)
      return answer?.channel.source === kind.kind ? answer : undefined
    },
    noticeStatus: id => {
      const receipt = store.receipts.get(id)
      return receipt?.kind === 'notice' ? receipt.status : undefined
    },
    supportsAttachments: (channel, images) => deps.sources.supportsAttachments(channel, images),
    notify: message => { deps.outbox.send(message) },
    report: (entry, value) => {
      if (!kind.health.includes(entry)) throw new Error(`The ${kind.kind} Source has no health entry ${entry}`)
      health.get(entry)?.set(value)
    },
  }
}
