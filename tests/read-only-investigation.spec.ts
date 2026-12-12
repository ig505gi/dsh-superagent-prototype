import { describe, expect, it } from 'vitest'
import { AssessmentSchema } from '../src/app/assessment.ts'
import { mandateInstructions, ticketExecution } from '../src/executor/paseo.ts'
import type { Ticket } from '../src/core/index.ts'
import { assessmentOutcome, READ_ONLY_INVESTIGATION_RULE as RULE, SettingsSchema, type Assessment } from '../src/policy.ts'
import { conversationMessage } from '../src/sources/paseo.ts'
import { paseoNotification } from '../src/sources/paseo-channel.ts'

const operator = { source: 'paseo', human: true, actor: { source: 'paseo', id: 'operator' }, meta: { agentId: 'receiver' } }
const basis = { source: 'paseo', via: 'admission' as const, cell: 'listedUnaddressed' as const,
  scope: { agentId: 'receiver' }, row: 'receiver', observation: { mode: 'auto' as const } }
const settings = (mode: 'auto' | 'observe' = 'auto') => SettingsSchema.parse({
  eval: { mode },
  policy: {
    rules: [
      { id: RULE, name: 'Read-only investigation', enabled: true, instruction: 'Investigate only.' },
      { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Implement typos.' },
    ],
    sources: { paseo: { allowed: [{ id: 'operator' }] } },
  },
})
const direction = { implementation_requested: false, investigation_requested: true,
  target_basis: 'specified', requires_design_decision: false, evidence: 'The operator asks why MR !8 failed.' }
const request = (): Assessment => ({
  decision: 'accept', direction, title: 'Investigate CI failure', scope: 'Explain the failure using read-only evidence.',
  reason: 'Specific investigation requested', intent_evidence: 'Why did MR !8 fail?', worktree_name: 'investigate-ci',
  rule_assessments: [{ rule_id: RULE, matched: true, reason: 'Specific investigation' },
    { rule_id: 'copy', matched: false, reason: 'No edit requested' }],
  acknowledgement: 'Investigating',
})
describe('inferred read-only investigation admission', () => {
  it('records an investigation independently of implementation and never emits an initial acknowledgement', () => {
    const parsed = AssessmentSchema.parse(request())
    const outcome = assessmentOutcome(parsed, settings(), 'inferred', operator, basis)
    expect(outcome).toMatchObject({ kind: 'accept', rules: [RULE], audit: { direction } })
    expect(outcome).not.toHaveProperty('acknowledgement')
    expect(assessmentOutcome(parsed, settings('observe'), 'inferred', operator, basis)).toMatchObject({ kind: 'ignore', audit: { would_accept: true } })
  })
  it('rejects unclear intent, implementation masquerading as investigation and mixed rule matches', () => {
    for (const candidate of [
      { ...request(), direction: { ...direction, investigation_requested: false } },
      { ...request(), direction: { ...direction, target_basis: 'undetermined' } },
      { ...request(), direction: { ...direction, implementation_requested: true } },
      { ...request(), direction: { ...direction, implementation_requested: true, investigation_requested: false } },
      { ...request(), direction: { ...direction, requires_design_decision: true } },
      { ...request(), rule_assessments: request().rule_assessments.map(rule => ({ ...rule, matched: true })) },
      { ...request(), rule_assessments: request().rule_assessments.map(rule => ({ ...rule, matched: rule.rule_id !== RULE })) },
    ]) expect(assessmentOutcome(candidate, settings(), 'inferred', operator, basis)).toMatchObject({ kind: 'ignore' })
  })
  it('does not grant a non-human, unlisted or different-source candidate the investigation mandate', () => {
    for (const trigger of [
      undefined,
      { ...operator, human: false },
      { ...operator, actor: { source: 'paseo', id: 'guest' } },
      { ...operator, source: 'gitlab', actor: { source: 'gitlab', id: 'operator' } },
    ]) expect(assessmentOutcome(request(), settings(), 'inferred', trigger, basis)).toMatchObject({ kind: 'ignore' })
    const unlisted = settings()
    unlisted.policy.sources.paseo!.allowed = []
    expect(assessmentOutcome(request(), unlisted, 'inferred', operator, basis)).toMatchObject({ kind: 'ignore' })
  })
  it('keeps deployments without the configured rule and invalid admission provenance from accepting an investigation', () => {
    const ordinary = settings()
    ordinary.policy.rules = ordinary.policy.rules.filter(rule => rule.id !== RULE)
    expect(assessmentOutcome({ ...request(), rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'misclassified' }] },
      ordinary, 'inferred', operator, basis)).toMatchObject({ kind: 'ignore' })
    for (const changed of [{ ...basis, row: 'different-receiver' }, { ...basis, cell: 'unlistedUnaddressed' as const },
      { ...basis, scope: {} }]) {
      expect(assessmentOutcome(request(), settings(), 'inferred', operator, changed)).toMatchObject({ kind: 'ignore' })
    }
    const implementation = { ...request(), direction: { ...direction, implementation_requested: true, investigation_requested: false },
      rule_assessments: [{ rule_id: RULE, matched: false, reason: 'Not investigation' }, { rule_id: 'copy', matched: true, reason: 'Edit' }] }
    expect(assessmentOutcome(implementation, settings(), 'inferred', operator, basis)).toMatchObject({ kind: 'accept', rules: ['copy'] })
  })
  it('keeps the investigation mandate limited for the worker and managed children', () => {
    const message = mandateInstructions({ strength: 'inferred', basis: { ...basis, rules: [RULE] }, actor: operator.actor })
    expect(message).toContain('grants read-only investigation only')
    expect(message).toContain('any managed child must not edit code')
    expect(message).toContain('separate authorization')
  })
  it('freezes only the configured investigation Profile on new investigation executions', () => {
    const ticket: Ticket = { id: '0123456789abcdef', title: 'Investigation', decisionId: 'decision',
      createdAt: '', updatedAt: '', channels: [], assignments: [], inputs: [], undelivered: [],
      origin: { triggerId: 'origin', triggerIds: ['origin'] }, mandate: {
        strength: 'inferred', policyVersion: 'v1', scope: 'Read only', basis: { ...basis, rules: [RULE] }, actor: operator.actor,
      } }
    const outcome = { kind: 'accept' as const, title: ticket.title, scope: 'Read only', reason: 'fixture', name: 'investigate-ci' }
    const cfg = settings()
    cfg.executor.model = { profileId: 'builder', name: 'Builder' }
    expect(ticketExecution(ticket, outcome, cfg, '/state')).not.toHaveProperty('profile')
    const profile = { profileId: 'investigator', name: 'Investigator' }
    cfg.executor.investigationModel = { ...profile }
    const execution = ticketExecution(ticket, outcome, cfg, '/state')
    expect(execution).toMatchObject({ profile, directory: '/state/investigations/investigate-ci-0123456789ab' })
    const normal = { ...ticket, mandate: { ...ticket.mandate, basis: { ...basis, rules: ['copy'] } } }
    expect(ticketExecution(normal, outcome, cfg, '/state')).not.toHaveProperty('profile')
    cfg.executor.investigationModel.name = 'Renamed'
    expect(execution.profile).toEqual(profile)
    cfg.executor.investigationModel = null
    expect(execution.profile).toEqual(profile)
    expect(ticketExecution(ticket, outcome, cfg, '/state')).not.toHaveProperty('profile')
  })
  it('fails closed if a stored mandate attempts to mix the reserved investigation rule with a coding rule', () => {
    const ticket: Ticket = { id: '0123456789abcdef', title: 'Mixed', decisionId: 'decision',
      createdAt: '', updatedAt: '', channels: [], assignments: [], inputs: [], undelivered: [],
      origin: { triggerId: 'origin', triggerIds: ['origin'] }, mandate: {
        strength: 'inferred', policyVersion: 'v1', scope: 'mixed', basis: { ...basis, rules: [RULE, 'copy'] }, actor: operator.actor,
      } }
    expect(mandateInstructions(ticket.mandate)).toContain('Stop and report dropped without taking action')
    expect(() => ticketExecution(ticket, { kind: 'accept', title: 'Mixed', scope: 'Mixed', reason: 'fixture', name: 'mixed-work' },
      settings(), '/state')).toThrow('Invalid read-only investigation mandate')
  })
  it('ignores a returned Superagent outbox notice even when it is recorded as user text', () => {
    const notification = paseoNotification({ id: 'receipt', channel: { source: 'paseo', thread: 'paseo:test', address: { agentId: 'test' } },
      text: 'Read-only findings', kind: 'reply', ticketId: 'ticket' })
    const rollout = JSON.stringify({ type: 'response_item', timestamp: '2026-11-28T01:00:00.000Z', payload: {
      type: 'message', role: 'user', id: 'receipt-message', content: [{ type: 'input_text', text: notification }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] },
    } })
    expect(conversationMessage(rollout)).toBeUndefined()
  })
})
