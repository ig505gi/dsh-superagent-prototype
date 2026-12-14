/** Resolve a role's selection from the live Paseo catalog before saving its launch configuration. */
import type { Context } from '../runtime/context.ts'
import type { ProfileRef, RoleModel } from '../policy.ts'

/** Lets startup isolate an unavailable worker selection from unrelated tickets. */
export class ProfileUnavailable extends Error {}

export async function resolveRoleModel(ctx: Context, requested: ProfileRef | string, frozen = false): Promise<RoleModel> {
  const profileId = typeof requested === 'string' ? requested : requested.profileId
  const catalog = await ctx.sessionController.modelCatalog()
  const profile = catalog.profiles.find(item => item.profileId === profileId)
  if (!profile?.available) {
    const name = profile?.name ?? (typeof requested === 'string' ? undefined : requested.name)
    const target = name ? `"${name}" (${profileId})` : `"${profileId}"`
    const failure = catalog.failures[0]?.message
    const instruction = frozen ? 'Restore the Profile with the same ID in Paseo and make its provider available, then retry the ticket.'
      : 'Choose an available profile from the Paseo daemon in Settings, or restore this Profile and retry.'
    throw new ProfileUnavailable(`${frozen ? 'Frozen investigation Profile' : 'Paseo Profile'} ${target} is missing or unavailable.${failure ? ` ${failure}` : ''} ${instruction}`)
  }
  const { available: _available, ...selection } = profile
  return selection
}
