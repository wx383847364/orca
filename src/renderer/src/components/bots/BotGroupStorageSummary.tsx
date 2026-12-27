import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { botTarget, callBotRpc } from '@/lib/bot-hosts'
import { useStructuredAgentSessionHostCapabilityState } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability'
import {
  BOTS_GROUP_STORAGE_RUNTIME_CAPABILITY,
  BOTS_GROUP_TOKENS_RUNTIME_CAPABILITY
} from '../../../../shared/bot-runtime-capabilities'
import type { Bot } from '../../../../shared/bot-types'
import type { BotGroup } from '../../../../shared/bots/bot-group'
import type {
  BotGroupStorage,
  BotGroupTokenUsage
} from '../../../../shared/bots/bot-group-command-schemas'
import { formatBytes } from '../../../../shared/text/format-bytes'

/** 用户明确请求时，读取 Host 的目录用量，并显示本机合计和各成员的结果。 */
export function BotGroupStorageSummary({ group, bots }: { group: BotGroup; bots: readonly Bot[] }) {
  const t = useTranslate()
  const intlLocale = useIntlLocale()
  const capability = useStructuredAgentSessionHostCapabilityState(
    botTarget(group),
    BOTS_GROUP_STORAGE_RUNTIME_CAPABILITY,
    true
  )
  const tokenCapability = useStructuredAgentSessionHostCapabilityState(
    botTarget(group),
    BOTS_GROUP_TOKENS_RUNTIME_CAPABILITY,
    true
  )
  const [tokens, setTokens] = useState<BotGroupTokenUsage | null>(null)
  const [tokensBusy, setTokensBusy] = useState(false)
  const [tokensFailed, setTokensFailed] = useState(false)
  const [storage, setStorage] = useState<BotGroupStorage | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (capability !== 'supported' && tokenCapability !== 'supported') {
    return null
  }

  /** 用量读取与目录扫描独立，避免索引加载影响目录统计。 */
  async function loadTokens() {
    setTokensBusy(true)
    setTokensFailed(false)
    try {
      setTokens(
        await callBotRpc<BotGroupTokenUsage>(group, 'bots.groups.tokens', { groupId: group.id })
      )
    } catch {
      setTokens(null)
      setTokensFailed(true)
    }
    setTokensBusy(false)
  }
  const tokensUnavailable = t('bots.groups.tokensUnavailable', 'Token usage unavailable')

  /** 保持读取只发生在该按钮入口，聊天和群资料刷新不扫描磁盘。 */
  async function load() {
    setBusy(true)
    setFailed(false)
    try {
      setStorage(
        await callBotRpc<BotGroupStorage>(group, 'bots.groups.storage', { groupId: group.id })
      )
    } catch {
      setFailed(true)
      setStorage(null)
    }
    setBusy(false)
  }
  const unavailable = t('bots.groups.storageUnavailable', 'Folder size unavailable')
  const status =
    failed || storage?.bytes === null
      ? unavailable
      : storage
        ? t('bots.groups.storageBytes', 'Folder size: {{size}}', {
            size: formatBytes(storage.bytes ?? 0)
          })
        : null
  return (
    <div className="grid gap-1 text-xs text-muted-foreground">
      {capability === 'supported' && (
        <Button
          variant="outline"
          size="sm"
          className="justify-self-start"
          disabled={busy}
          onClick={() => void load()}
        >
          {busy
            ? t('bots.groups.storageMeasuring', 'Measuring folders…')
            : t('bots.groups.storageMeasure', 'Measure folder usage')}
        </Button>
      )}
      <div role="status">{status}</div>
      {storage?.partial && (
        <div>
          {t('bots.groups.storagePartial', 'Some folders could not be measured on this computer.')}
        </div>
      )}
      {storage && (
        <ul className="max-h-24 overflow-auto scrollbar-sleek">
          {storage.members.map(({ botId, bytes }) => {
            // 以同一 Host 上的成员 ID 查找显示名。
            const bot = bots.find((entry) => entry.hostId === group.hostId && entry.id === botId)
            return (
              <li key={botId} className="flex justify-between gap-2">
                <span className="truncate">{bot?.name ?? botId}</span>
                <span>{bytes === null ? unavailable : formatBytes(bytes)}</span>
              </li>
            )
          })}
        </ul>
      )}
      {tokenCapability === 'supported' && (
        <>
          <Button
            variant="outline"
            size="sm"
            className="justify-self-start"
            disabled={tokensBusy}
            onClick={() => void loadTokens()}
          >
            {tokensBusy
              ? t('bots.groups.tokensLoading', 'Reading token usage…')
              : t('bots.groups.tokensRead', 'Read token usage')}
          </Button>
          <div role="status">
            {typeof tokens?.tokens === 'number'
              ? t('bots.groups.tokensTotal', 'Group tokens: {{value}}', {
                  value: tokens.tokens.toLocaleString(intlLocale)
                })
              : tokens || tokensFailed
                ? tokensUnavailable
                : null}
          </div>
          {tokens?.partial && (
            <div>
              {t(
                'bots.groups.tokensPartial',
                'Some conversations have no indexed token count on this computer.'
              )}
            </div>
          )}
          {tokens && (
            <ul className="max-h-24 overflow-auto scrollbar-sleek">
              {tokens.members.map((member) => {
                // 退群成员的旧会话参与群合计，目前仍在群的成员有独立用量行。
                const name = bots.find(
                  (bot) => bot.hostId === group.hostId && bot.id === member.botId
                )?.name
                return (
                  <li key={member.botId} className="flex justify-between gap-2">
                    <span className="truncate">{name ?? member.botId}</span>
                    <span>
                      {member.tokens === null
                        ? tokensUnavailable
                        : member.tokens.toLocaleString(intlLocale)}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </div>
  )
}
