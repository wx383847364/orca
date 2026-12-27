import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { join } from 'node:path'
import type { UsageCall } from '../../shared/backend/backend-service-contract'

type HostUsageAnalytics = (call: UsageCall) => Promise<unknown>

export const providerSessionTokenIds = lazyZodSchema(() =>
  z.array(z.string().min(1).max(512)).max(512)
)
const providerSessionTokenRows = lazyZodSchema(() =>
  z.array(z.tuple([z.string(), z.number().int().nonnegative()])).max(512)
)
type ProviderSessionTokenUsage = (method: string, ids: readonly string[]) => Promise<unknown>

let hostSessionTokenUsage: ProviderSessionTokenUsage | null = null
let hostUsageAnalytics: HostUsageAnalytics | null = null
let hostUsageDataDir: (() => string) | null = null

/** Each host process has one usage service: the desktop's backend process or orcad's own. */
export function provideHostUsageAnalytics(
  analytics: HostUsageAnalytics,
  dataDir: () => string,
  sessionTokenUsage: ProviderSessionTokenUsage
): void {
  hostUsageAnalytics = analytics
  hostUsageDataDir = dataDir
  hostSessionTokenUsage = sessionTokenUsage
}

/** Where this host's usage service keeps a provider's cache file; null before the service is provided. */
export function hostUsageCacheFile(fileName: string): string | null {
  return hostUsageDataDir ? join(hostUsageDataDir(), fileName) : null
}

/**
 * 仅供 Host 内部按已鉴权会话查用量。公开 Usage 接口继续使用原有的权限和范围。
 */
export async function readProviderSessionTokens(
  provider: 'codex' | 'claude',
  ids: readonly string[]
): Promise<Map<string, number>> {
  if (!hostSessionTokenUsage || ids.length === 0) {
    return new Map()
  }
  const rows = await hostSessionTokenUsage(`${provider}Usage:getSessionTokenTotals`, ids)
  return new Map(providerSessionTokenRows.parse(rows))
}

export function invokeHostUsageAnalytics(call: UsageCall): Promise<unknown> {
  if (!hostUsageAnalytics) {
    return Promise.reject(new Error('Usage analytics are not available on this host.'))
  }
  return hostUsageAnalytics(call)
}
