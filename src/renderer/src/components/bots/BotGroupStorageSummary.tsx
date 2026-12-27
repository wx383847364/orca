import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { botTarget, callBotRpc } from '@/lib/bot-hosts'
import { useStructuredAgentSessionHostCapabilityState } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability'
import { BOTS_GROUP_STORAGE_RUNTIME_CAPABILITY } from '../../../../shared/bot-runtime-capabilities'
import type { Bot } from '../../../../shared/bot-types'
import type { BotGroup } from '../../../../shared/bots/bot-group'
import type { BotGroupStorage } from '../../../../shared/bots/bot-group-command-schemas'
import { formatBytes } from '../../../../shared/text/format-bytes'

/** 用户明确请求时，读取 Host 的目录用量，并显示本机合计和各成员的结果。 */
export function BotGroupStorageSummary({ group, bots }: { group: BotGroup; bots: readonly Bot[] }) {
  const t = useTranslate()
  const capability = useStructuredAgentSessionHostCapabilityState(
    botTarget(group),
    BOTS_GROUP_STORAGE_RUNTIME_CAPABILITY,
    true
  )
  const [storage, setStorage] = useState<BotGroupStorage | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (capability !== 'supported') {
    return null
  }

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
    } finally {
      setBusy(false)
    }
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
    </div>
  )
}
