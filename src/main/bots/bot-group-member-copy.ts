import { join } from 'node:path'
import { isUploadAvatar } from '../../shared/bot-avatar'
import type { Bot } from '../../shared/bot-types'
import { freeBotName as numberedBotName } from '../../shared/bots/bot-template-view'
import type { BotController, BotControllerDependencies } from './bot-controller'
import { persistBotStore, requireBotStore, requireStoredBot } from './bot-controller-store'
import { assertBotHomePresent, assertBotOwnsHome, botHomeFolder } from './bot-home'
import { allocateBotHome } from './bot-home-allocation'
import { newBotRecord } from './bot-new-record'

/** 复制角色和运行偏好，为独立群分配干净的 Bot 和目录。 */
export function botMemberCopier(
  controller: Pick<BotController, 'readAvatarUpload' | 'setAvatarImage'>,
  getDeps: () => BotControllerDependencies,
  serialize: (work: () => Promise<Bot>) => Promise<Bot>
): (sourceBotId: string, groupId: string) => Promise<Bot> {
  // 接收群创建请求，重试按创建请求和源成员认领持久化的副本。
  return async (sourceBotId, groupId) => {
    const deps = getDeps()
    const { png, avatar } = await controller.readAvatarUpload(sourceBotId)
    // 序列化分配，以便并发请求重用已保存的副本。
    const copy = await serialize(async () => {
      const store = requireBotStore(deps.getStore())
      const existing = store.getBots().find(
        // 副本允许改名，不依赖它在创建时得到的名字。
        (bot) =>
          bot.copiedForGroup?.groupId === groupId && bot.copiedForGroup.sourceBotId === sourceBotId
      )
      if (existing) {
        return existing
      }
      const source = requireStoredBot(store, sourceBotId)
      const sourceHome = botHomeFolder(source, deps.botsRoot())
      await assertBotHomePresent(sourceHome, deps.filesystem)
      await assertBotOwnsHome(deps.filesystem, sourceHome, source.id)
      const soul = await deps.filesystem.readText(join(sourceHome, 'SOUL.md'))
      if (soul === null) {
        throw new Error('The source bot’s role instructions could not be read.')
      }
      // 白名单只复制角色和偏好，源成员的记忆、项目链接和自动运行设置留在原成员。
      const input = {
        name: numberedBotName(
          source.name,
          (store.getBotsIncludingPending?.() ?? store.getBots()).map((bot) => bot.name)
        ),
        agent: source.agent,
        launch: source.launch,
        permissionMode: source.permissionMode,
        avatar: isUploadAvatar(source.avatar) ? null : source.avatar,
        avatarColor: source.avatarColor ?? undefined,
        avatarOutfit: source.avatarOutfit ?? undefined
      }
      const draft = { ...newBotRecord(input, Date.now()), copiedForGroup: { groupId, sourceBotId } }
      const home = await allocateBotHome(deps, store, draft, input, undefined, soul)
      const bot = { ...draft, ...home }
      store.saveBot(bot)
      await persistBotStore(store)
      deps.notifyBotsWritten(true)
      return bot
    })
    // 头像写入器按新 Bot 身份建立缓存。
    return png && isUploadAvatar(avatar) && !isUploadAvatar(copy.avatar)
      ? controller.setAvatarImage(copy.id, png)
      : copy
  }
}
