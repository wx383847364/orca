import { useState } from 'react'
import { ListGroup, ListRow } from '../components/list/ListGroup'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { SettingsNote } from '../settings/settings-screen-frame'
import type { RpcClient } from '../transport/rpc/rpc-client-contract'
import type { BotGroup } from '../../../src/shared/bots/bot-group'
import type { BotGroupStorage } from '../../../src/shared/bots/bot-group-command-schemas'
import { formatBytes } from '../../../src/shared/text/format-bytes'
import { groupStorage } from './bot-group-operations'
import type { PhoneBot } from './core/host-bots-operations'

/** 在群成员页按需请求群目录及各成员的逻辑大小。 */
export function MobileBotGroupStorage({
  group,
  bots,
  client
}: {
  group: BotGroup
  bots: readonly PhoneBot[]
  client: RpcClient
}) {
  const t = useMobileTranslation()
  const [storage, setStorage] = useState<BotGroupStorage | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  /** 读取记录所在主机的目录大小，用空结果显式展示无法统计的情况。 */
  async function load() {
    setBusy(true)
    setFailed(false)
    try {
      setStorage(groupStorage.interpret(await groupStorage.request(client, { groupId: group.id })))
    } catch {
      setFailed(true)
      setStorage(null)
    } finally {
      setBusy(false)
    }
  }
  const unavailable = t('bots.groups.storageUnavailable', 'Folder size unavailable')
  const bytes = storage?.bytes
  return (
    <>
      <ListGroup>
        <ListRow
          title={
            busy
              ? t('bots.groups.storageMeasuring', 'Measuring folders…')
              : t('bots.groups.storageMeasure', 'Measure folder usage')
          }
          subtitle={
            typeof bytes === 'number'
              ? t('bots.groups.storageBytes', 'Folder size: {{size}}', { size: formatBytes(bytes) })
              : failed || bytes === null
                ? unavailable
                : undefined
          }
          disabled={busy}
          onPress={() => void load()}
        />
        {storage?.members.map(({ botId, bytes: size }) => (
          // 只为结果中的同机成员显示大小。
          <ListRow
            key={botId}
            title={bots.find((bot) => bot.id === botId)?.name ?? botId}
            subtitle={size === null ? unavailable : formatBytes(size)}
          />
        ))}
      </ListGroup>
      {storage?.partial ? (
        <SettingsNote>
          {t('bots.groups.storagePartial', 'Some folders could not be measured on this computer.')}
        </SettingsNote>
      ) : null}
    </>
  )
}
