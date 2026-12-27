import { dirname, join, relative, resolve } from 'node:path'
import { errnoCodeOrUnknown } from '../../shared/errors/errno-code'
import {
  isPathInsideOrEqual,
  normalizeRuntimePathForComparison
} from '../../shared/file-access/cross-platform-path'
import type { RuntimeStore } from '../runtime/construction/runtime-store-contract'
import type { BotControllerDependencies } from './bot-controller'
import { mapWithConcurrency } from '../../shared/concurrency/map-with-concurrency'
import type { Bot } from '../../shared/bot-types'
import type { BotGroup } from '../../shared/bots/bot-group'
import type { BotGroupStorage } from '../../shared/bots/bot-group-command-schemas'
import { scanLocalWorkspaceFolderSize } from '../workspaces/space-analysis/workspace-space-local-scan'
import { botHomeFolder, botsRootFolder, localBotHomeFilesystem } from './bot-home'

/** Resolves `<bots root>/group-<slug>` only when it is a direct child under `botsRoot`. */
export function resolveBotGroupHomeFolder(botsRoot: string, folder: string): string | null {
  if (!folder.startsWith('group-') || /[/\\\0]/.test(folder) || folder === '..') {
    return null
  }
  const root = resolve(botsRoot)
  const target = resolve(root, folder)
  return relative(root, target) === folder &&
    normalizeRuntimePathForComparison(dirname(target)) === normalizeRuntimePathForComparison(root)
    ? target
    : null
}

/** 统计群目录和同机成员各自的目录。跨主机成员、无法读取的目录使群合计标为部分统计。 */
export async function readBotGroupStorage(
  group: BotGroup,
  bots: readonly Bot[],
  callerSignal?: AbortSignal
): Promise<BotGroupStorage> {
  const root = botsRootFolder()
  const groupPath = resolveBotGroupHomeFolder(root, group.folder)
  const botPaths = group.members.map(({ botId }) => {
    // 只使用主机已保存的 Bot 目录，远端成员由各自的主机管理。
    const bot = bots.find((candidate) => candidate.id === botId && candidate.hostId === 'local')
    return bot && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(bot.folder) ? botHomeFolder(bot, root) : null
  })
  const paths = [...new Set([groupPath, ...botPaths])]
  const timeout = AbortSignal.timeout(8_000)
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
  // 限制每次读取占用的 I/O 并发，超时后未读目录也统一返回未知。
  const sizes = await mapWithConcurrency(paths, 2, (path) =>
    path && !signal.aborted ? scanLocalWorkspaceFolderSize(path, signal) : Promise.resolve(null)
  )
  const sizeByPath = new Map(paths.map((path, i) => [path, sizes[i]]))
  const known = sizes.filter((size) => size !== null)
  return {
    bytes: known.length ? known.reduce((total, bytes) => total + bytes, 0) : null,
    partial: known.length < paths.length || Boolean(group.remoteMembers?.length),
    members: group.members.map(({ botId }, i) => ({
      botId,
      bytes: sizeByPath.get(botPaths[i]) ?? null
    }))
  }
}

/** Removes `<bots root>/group-<slug>` on disk after containment, non-bot, and surviving-reference checks. */
export async function removeBotGroupHomeFolder(
  deps: Pick<BotControllerDependencies, 'botsRoot' | 'filesystem' | 'getStore'>,
  folder: string,
  excludeWorkspaceId?: string
): Promise<boolean> {
  const target = resolveBotGroupHomeFolder(deps.botsRoot(), folder)
  const store = target ? (deps.getStore?.() ?? null) : null
  if (
    !target ||
    !store?.getFolderWorkspaces ||
    !store.getRepos ||
    (await deps.filesystem.readText(join(target, 'bot.json'))) !== null
  ) {
    return false
  }
  const isUsed = (p?: string) => (p ? isPathInsideOrEqual(target, p) : false)
  const referenced =
    store
      .getFolderWorkspaces()
      .some((f) => f.id !== excludeWorkspaceId && !f.connectionId && isUsed(f.folderPath)) ||
    store.getRepos().some((r) => !r.connectionId && isUsed(r.path))
  if (referenced) {
    return false
  }
  await deps.filesystem.removeTree(target).catch((error: unknown) => {
    if (errnoCodeOrUnknown(error) !== 'ENOENT') {
      throw error
    }
  })
  return true
}

/** Removes a group's folder workspace and its `<bots root>/group-<slug>` directory without taking the bot queue. */
export async function removeBotGroupHome(
  runtime: {
    deleteFolderWorkspace: (id: string, options?: { allowBotHome?: boolean }) => Promise<unknown>
    requireStore?: () => RuntimeStore
    getStore?: () => RuntimeStore | null
    botHomeDeps?: Pick<BotControllerDependencies, 'botsRoot' | 'filesystem'> & {
      getStore?: () => RuntimeStore | null
    }
  },
  home: { folderWorkspaceId: string; folder?: string }
): Promise<void> {
  await runtime.deleteFolderWorkspace(home.folderWorkspaceId, { allowBotHome: true })
  if (!home.folder) {
    return
  }
  const d = runtime.botHomeDeps
  const getStore =
    d?.getStore ??
    (() => {
      try {
        return runtime.getStore ? runtime.getStore() : (runtime.requireStore?.() ?? null)
      } catch {
        return null
      }
    })
  const deps = {
    botsRoot: d?.botsRoot ?? botsRootFolder,
    filesystem: d?.filesystem ?? localBotHomeFilesystem,
    getStore
  }
  await removeBotGroupHomeFolder(deps, home.folder, home.folderWorkspaceId).catch((err: unknown) =>
    console.warn('[bot-groups] could not remove group home folder', err)
  )
}
