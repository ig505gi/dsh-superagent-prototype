/** Resolve saved Profile identities against the connected daemon before launching conversations. */
import type { createHostClient } from '@getpaseo/client/node'
import { resolveRoleModel } from '../app/role-models.ts'
import { RoleModelSchema, type ProfileRef, type RoleModel } from '../policy.ts'
import type { Context } from './context.ts'
import type { ModelCatalog, ModelSelection } from './types.ts'

/** How long launch parameters may be reused for a Profile that is still available. */
const PROFILE_CACHE_MS = 30 * 60 * 1000
const nonempty = (value: string | undefined): string | undefined => value?.trim() ? value : undefined
export const launchConfig = ({ profileId: _id, name: _name, ...config }: RoleModel): ModelSelection => config

type CatalogClient = Pick<ReturnType<typeof createHostClient>, 'getDaemonConfig' | 'listAvailableProviders'>
export async function paseoCatalog(client: CatalogClient, ready: Promise<void>): Promise<ModelCatalog> {
  const [daemon, availability] = await Promise.allSettled([
    ready.then(() => client.getDaemonConfig()),
    ready.then(() => client.listAvailableProviders()),
  ])
  const failures: { id: string; name: string; message: string }[] = []
  if (daemon.status === 'rejected') failures.push({ id: 'profiles', name: 'Paseo', message: 'Could not read Agent Profiles from the Paseo daemon.' })
  const providers = availability.status === 'fulfilled' && !availability.value.error ? availability.value.providers : undefined
  if (!providers) failures.push({ id: 'providers', name: 'Paseo', message: 'Could not check which Paseo providers are available.' })
  const profiles = daemon.status === 'fulfilled' ? daemon.value.config.agentProfiles ?? [] : []
  return { failures, profiles: profiles.flatMap(profile => {
    const parsed = RoleModelSchema.safeParse({ profileId: profile.id, name: profile.name, provider: profile.provider,
      model: nonempty(profile.model), modeId: nonempty(profile.modeId), thinkingOptionId: nonempty(profile.thinkingOptionId), featureValues: profile.featureValues })
    return parsed.success ? [{ ...parsed.data, available: providers?.some(provider => provider.provider === profile.provider && provider.available) ?? false }] : []
  }) }
}

/** Reuses launch parameters while checking live availability and discarding lookups invalidated by a settings save. */
export class LaunchProfiles {
  private readonly profileCache = new Map<string, { at: number; profile: RoleModel }>()
  private profileCacheGeneration = 0
  constructor(private readonly context: Context) {}
  /** Invalidate resolved launch parameters after a Profile is selected or its settings change. */
  invalidate(profileId?: string): void {
    this.profileCacheGeneration++
    if (profileId) this.profileCache.delete(profileId)
    else this.profileCache.clear()
  }
  async resolve(selection: ProfileRef | string, frozen = false): Promise<RoleModel> {
    const profileId = typeof selection === 'string' ? selection : selection.profileId
    for (let attempt = 0; attempt < 2; attempt++) {
      const generation = this.profileCacheGeneration
      const requested = typeof selection === 'string' ? this.profileCache.get(profileId)?.profile ?? selection : selection
      // A warm launch cache still needs a live availability check before creating a conversation.
      const result = await resolveRoleModel(this.context, requested, frozen).then(profile => ({ profile }), (error: unknown) => ({ error }))
      if (generation !== this.profileCacheGeneration) continue
      if ('error' in result) throw result.error
      const { profile } = result
      const cached = this.profileCache.get(profileId)
      if (cached && Date.now() - cached.at < PROFILE_CACHE_MS && cached.profile.provider === profile.provider) return cached.profile
      this.profileCache.set(profileId, { at: Date.now(), profile })
      return profile
    }
    throw new Error(`The Paseo Profile catalog changed during launch of "${profileId}". Retry after Profile settings stabilize.`)
  }
}
