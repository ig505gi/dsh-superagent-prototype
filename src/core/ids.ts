/** Stable content-derived identifiers; equal inputs always produce the same id. */
import { createHash } from 'node:crypto'
import type { Trigger } from './model.ts'
export function key(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32)
}

/** One direct answer per frontdesk message and image set, even if the dispatcher rephrases it on retry. */
export const frontdeskAnswerId = (trigger: Pick<Trigger, 'source' | 'id'>, attachmentIds: readonly string[] = []): string =>
  key(`${trigger.source}-answer`, trigger.id, ...[...new Set(attachmentIds)].sort())
