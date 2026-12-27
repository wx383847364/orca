import { botGroupRoomMembers, botGroupSessionIds, type BotGroup } from '../../shared/bots/bot-group'
import type { BotGroupTokenUsage } from '../../shared/bots/bot-group-command-schemas'
import {
  isAgentSessionHandleProvider,
  type AgentSessionProviderHandleChain
} from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { readProviderSessionTokens } from '../usage/host-usage-analytics'
import { withTimeout } from '../../shared/concurrency/promise-timeout-fallback'

const PROVIDERS = ['codex', 'claude'] as const
type Provider = (typeof PROVIDERS)[number]
type SessionKey = `${Provider}:${string}`
const READ_LIMIT = 512

/** 只统计群的原始房间及其子话题，个人会话和同目录内的其他历史不归入群。 */
export async function readBotGroupTokens(
  group: BotGroup,
  signal?: AbortSignal,
  recordStore: {
    getRecord: (id: string) => { providerHandleChain: AgentSessionProviderHandleChain } | null
  } | null = readAgentSessionRecordStore(),
  readTokens = readProviderSessionTokens
): Promise<BotGroupTokenUsage> {
  const sessions = [...new Set(botGroupSessionIds([group, ...(group.threads ?? [])]))]
  const handlesBySession = new Map<string, Set<SessionKey>>()
  const idsByProvider: Record<Provider, Set<string>> = { codex: new Set(), claude: new Set() }
  for (const sessionId of sessions) {
    signal?.throwIfAborted()
    const record = recordStore?.getRecord(sessionId)
    const keys = new Set<SessionKey>()
    for (const { handle } of record?.providerHandleChain ?? []) {
      // Resume 会重复引用同一个 provider ID。保留切换前后的独立 ID，各算一次。
      if (isAgentSessionHandleProvider(handle.agent) && handle.nativeId) {
        idsByProvider[handle.agent].add(handle.nativeId)
        keys.add(`${handle.agent}:${handle.nativeId}`)
      }
    }
    handlesBySession.set(sessionId, keys)
  }
  const results = await Promise.all(
    // 某个提供方无用量或扫描超时，不影响返回可用的另一方结果。
    PROVIDERS.map(async (provider) => {
      const ids = [...idsByProvider[provider]].slice(0, READ_LIMIT)
      const read = await withTimeout(readTokens(provider, ids), 8_000, new Map<string, number>())
      return { provider, read }
    })
  )
  signal?.throwIfAborted()
  const tokensByHandle = new Map<SessionKey, number>()
  for (const { provider, read } of results) {
    for (const [id, tokens] of read) {
      tokensByHandle.set(`${provider}:${id}`, tokens)
    }
  }
  /** 群或成员的多房间用量按提供方会话去重，有缺口时显式返回部分统计。 */
  const summarize = (ids: readonly string[]) => {
    const keys = new Set<SessionKey>()
    let partial = false
    for (const id of ids) {
      const handles = handlesBySession.get(id)
      if (!handles?.size) {
        partial = true
        continue
      }
      for (const handle of handles) {
        keys.add(handle)
      }
    }
    let tokens: number | null = null
    for (const key of keys) {
      const count = tokensByHandle.get(key)
      if (count === undefined) {
        partial = true
      } else {
        tokens = (tokens ?? 0) + count
      }
    }
    return { tokens, partial }
  }
  const members = Map.groupBy(botGroupRoomMembers(group).flat(), (member) => member.botId)
  const totals = summarize(sessions)
  return {
    tokens: totals.tokens,
    partial: totals.partial || Boolean(group.remoteMembers?.length),
    members: [...members].map(([botId, seats]) => {
      // 已退群会话保留在群合计，成员行只展示目前仍可归属到该成员的会话。
      return { botId, ...summarize(seats.map((seat) => seat.sessionId)) }
    })
  }
}
