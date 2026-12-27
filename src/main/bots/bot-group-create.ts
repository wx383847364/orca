import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { Bot } from '../../shared/bot-types'
import { BotFailureError } from '../../shared/bots/bot-failure-copy'
import type { BotGroup, BotGroupCreate } from '../../shared/bots/bot-group'
import { runKeyedSerializedOperation } from '../../shared/concurrency/keyed-serialized-operations'
import { closeSessions, startMembers } from './bot-group-member-sessions'
import { requireGroupBots } from './bot-group-membership'
import { resolveNewGroupRemoteMembers } from './bot-group-remote'
import type { BotGroupRuntime } from './bot-group-runtime'
import { newBotGroupSeatPermissions } from './bot-home-permission-sync'
import { removeBotGroupHome } from './bot-home-workspace'

/** 从现有成员创建普通群，或用已确认的成员创建独立副本。 */
export async function createBotGroup(
  groups: BotGroupRuntime,
  input: z.infer<typeof BotGroupCreate>
): Promise<BotGroup> {
  const id = input.copyRequestId ?? randomUUID()
  if (!input.copyRequestId) {
    const bots = requireGroupBots(groups, input.botIds)
    return saveNewGroup(
      groups,
      input,
      id,
      bots,
      await resolveNewGroupRemoteMembers(groups, bots, input)
    )
  }
  if (input.remoteBots?.length) {
    throw new BotFailureError('groupLocalOnly')
  }
  // 同一个复制请求不能并发创建多套 Bot。
  return runKeyedSerializedOperation(groups.queues, id, async () => {
    const existing = groups.store.list({ strict: true }).find((group) => group.id === id)
    if (existing) {
      if (
        existing.copiedFrom?.name !== input.name ||
        JSON.stringify(existing.copiedFrom.botIds) !== JSON.stringify(input.botIds)
      ) {
        throw new Error('This group copy request was already used for another group.')
      }
      return existing
    }
    const sources = requireGroupBots(groups, input.botIds)
    const copies: Bot[] = []
    try {
      for (const source of sources) {
        copies.push(await groups.runtime.bots.copyGroupMember(source.id, id))
      }
      return await saveNewGroup(groups, input, id, copies, [])
    } catch (error) {
      // 保存后若通知失败，让相同请求重读已提交的群，保留正在使用的成员。
      if (groups.store.list({ strict: true }).some((group) => group.id === id)) {
        throw error
      }
      // 仅清理复制过程中分配的成员。
      const owned = groups.runtime.bots.list().filter((bot) => bot.copiedForGroup?.groupId === id)
      const cleanups = await Promise.allSettled(
        owned.map((bot) => groups.runtime.bots.delete({ botId: bot.id, deleteFolder: true }))
      )
      const failed = cleanups.filter((cleanup) => cleanup.status === 'rejected')
      if (failed.length) {
        throw new AggregateError(
          [error, ...failed.map((cleanup) => cleanup.reason)],
          'Group copy failed and could not clean up every copy.'
        )
      }
      throw error
    }
  })
}

/** 将已准备的成员接入同一个群创建流程，群保存成功后才公布会话。 */
async function saveNewGroup(
  groups: BotGroupRuntime,
  input: z.infer<typeof BotGroupCreate>,
  id: string,
  bots: Bot[],
  remoteMembers: Awaited<ReturnType<typeof resolveNewGroupRemoteMembers>>
): Promise<BotGroup> {
  const permissions = newBotGroupSeatPermissions(groups.runtime)
  const members = await startMembers(groups, bots, permissions)
  let home: Awaited<ReturnType<typeof groups.runtime.bots.createGroupHome>> | null = null
  let group: BotGroup
  try {
    home = await groups.runtime.bots.createGroupHome(input.name, bots[0].agent)
    group = {
      id,
      name: input.name,
      hostId: 'local',
      revision: 1,
      ...home,
      members,
      ...(remoteMembers.length > 0 ? { remoteMembers } : {}),
      replyMode: { kind: 'bot', botId: bots[0].id },
      ...(input.copyRequestId ? { copiedFrom: { name: input.name, botIds: input.botIds } } : {}),
      createdAt: Date.now()
    }
    groups.store.put(group)
  } catch (error) {
    await closeSessions(groups, members)
    if (home) {
      // 保留创建失败和收尾失败的原因。
      await removeBotGroupHome(groups.runtime, home).catch((cleanup: unknown) => {
        throw new AggregateError([error, cleanup], 'Group creation and cleanup failed.')
      })
    }
    throw error
  }
  permissions.save()
  groups.trackHomeFolderId?.(group.folderWorkspaceId)
  groups.changed()
  return group
}
