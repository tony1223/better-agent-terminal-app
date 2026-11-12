import { createChannels, type Channels } from '@/api/channels'
import { useConnectionStore, type ProfileContext } from './connection-store'

/** A temporary context lets forms work on another profile without remounting
 * the navigation stack or changing the profile currently being viewed. */
export async function withWorkspaceProfile<T>(profileId: string, viewedProfileId: string | null, action: (access: {
  channels: Channels; current: () => boolean; emptyProfileAllowed: boolean
}) => Promise<T>): Promise<T> {
  const connection = useConnectionStore.getState()
  const { channels, client } = connection
  const current = () => useConnectionStore.getState().channels === channels && useConnectionStore.getState().client === client
  if (!channels || !profileId) throw new Error('Select a profile before creating a workspace')
  if (profileId === viewedProfileId) {
    return action({ channels, current, emptyProfileAllowed: connection.profileStatus === 'ready' && connection.profileContext?.profileId === profileId })
  }
  if (!client?.supportsProfileContext) throw new Error('Update BAT on the host to create workspaces in another profile')
  let context: ProfileContext | undefined
  try {
    context = await client.invokeParams<ProfileContext>('profile:open', { profileId })
    if (!current()) throw new Error('Connection changed')
    if (!context.contextId || context.profileId !== profileId || context.status !== 'ready') throw new Error('Profile unavailable')
    return await action({ channels: createChannels(client.scoped(context.contextId), client), current, emptyProfileAllowed: true })
  } finally {
    if (context?.contextId) await client.invokeParams('profile:close', { contextId: context.contextId }).catch(() => {})
  }
}
