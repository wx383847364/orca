import { intlLocaleFor } from '../i18n/ui-intl-locale'
import { useState } from 'react'
import { ListGroup, ListRow } from '../components/list/ListGroup'
import { useMobileTranslation, useMobileUiLocale } from '../i18n/use-mobile-translation'
import { SettingsNote } from '../settings/settings-screen-frame'
import type { RpcClient } from '../transport/rpc/rpc-client-contract'
import type { BotGroup } from '../../../src/shared/bots/bot-group'
import type {
  BotGroupStorage,
  BotGroupTokenUsage
} from '../../../src/shared/bots/bot-group-command-schemas'
import { formatBytes } from '../../../src/shared/text/format-bytes'
import { groupStorage, groupTokens } from './bot-group-operations'
import type { PhoneBot } from './core/host-bots-operations'

/** 在群成员页按需请求群目录及各成员的逻辑大小。 */
export function MobileBotGroupStorage({
  group,
  bots,
  client,
  canReadStorage,
  canReadTokens
}: {
  group: BotGroup
  bots: readonly PhoneBot[]
  client: RpcClient
  canReadStorage: boolean
  canReadTokens: boolean
}) {
  const t = useMobileTranslation()
  const locale = intlLocaleFor(useMobileUiLocale())
  const [tokens, setTokens] = useState<BotGroupTokenUsage | null>(null)
  const [tokensBusy, setTokensBusy] = useState(false)
  const [tokensFailed, setTokensFailed] = useState(false)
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
    }
    setBusy(false)
  }
  /** 读取提供方用量索引中的群会话 Token，目录用量保留原先的结果。 */
  async function loadTokens() {
    setTokensBusy(true)
    setTokensFailed(false)
    try {
      setTokens(groupTokens.interpret(await groupTokens.request(client, { groupId: group.id })))
    } catch {
      setTokens(null)
      setTokensFailed(true)
    }
    setTokensBusy(false)
  }
  const unavailable = t('bots.groups.storageUnavailable', 'Folder size unavailable')
  const tokensUnavailable = t('bots.groups.tokensUnavailable', 'Token usage unavailable')
  const bytes = storage?.bytes
  return (
    <>
      {canReadStorage && (
        <ListGroup>
          <ListRow
            title={
              busy
                ? t('bots.groups.storageMeasuring', 'Measuring folders…')
                : t('bots.groups.storageMeasure', 'Measure folder usage')
            }
            subtitle={
              typeof bytes === 'number'
                ? t('bots.groups.storageBytes', 'Folder size: {{size}}', {
                    size: formatBytes(bytes)
                  })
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
      )}
      {storage?.partial ? (
        <SettingsNote>
          {t('bots.groups.storagePartial', 'Some folders could not be measured on this computer.')}
        </SettingsNote>
      ) : null}
      {canReadTokens && (
        <ListGroup>
          <ListRow
            title={
              tokensBusy
                ? t('bots.groups.tokensLoading', 'Reading token usage…')
                : t('bots.groups.tokensRead', 'Read token usage')
            }
            subtitle={
              typeof tokens?.tokens === 'number'
                ? t('bots.groups.tokensTotal', 'Group tokens: {{value}}', {
                    value: tokens.tokens.toLocaleString(locale)
                  })
                : tokens || tokensFailed
                  ? tokensUnavailable
                  : undefined
            }
            onPress={() => void loadTokens()}
            disabled={tokensBusy}
          />
          {tokens?.members.map((member) => (
            // 现有成员各自显示已统计的会话用量，未知和零用量分别显示。
            <ListRow
              key={member.botId}
              title={bots.find((bot) => bot.id === member.botId)?.name ?? member.botId}
              subtitle={
                member.tokens === null ? tokensUnavailable : member.tokens.toLocaleString(locale)
              }
            />
          ))}
        </ListGroup>
      )}
      {tokens?.partial ? (
        <SettingsNote>
          {t(
            'bots.groups.tokensPartial',
            'Some conversations have no indexed token count on this computer.'
          )}
        </SettingsNote>
      ) : null}
    </>
  )
}
