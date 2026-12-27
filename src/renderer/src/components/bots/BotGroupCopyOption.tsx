import { useRef, useState } from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { useTranslate } from '@/i18n/use-translate'
import { botTarget, type BotOnHost } from '@/lib/bot-hosts'
import { useStructuredAgentSessionHostCapabilityState } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability'
import { BOTS_GROUP_COPY_RUNTIME_CAPABILITY } from '../../../../shared/bot-runtime-capabilities'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'

/** 维护同机群复制开关和请求标识，并拒绝将复制请求送给旧版 Host。 */
export function useBotGroupCopy(host?: BotOnHost) {
  const [enabled, setEnabled] = useState(false)
  const request = useRef<{ selection: string; id: string } | null>(null)
  const state = useStructuredAgentSessionHostCapabilityState(
    host ? botTarget(host) : null,
    BOTS_GROUP_COPY_RUNTIME_CAPABILITY,
    true
  )
  const supported = state === 'supported'
  return {
    enabled,
    supported,
    blocked: enabled && !supported,
    setEnabled,
    /** 网络失败后重试时，相同的成员与名称沿用已生成的请求 ID。 */
    requestFields(hostId: ExecutionHostId, roster: { name: string; botIds: string[] }) {
      if (!enabled) {
        return {}
      }
      const selection = JSON.stringify([hostId, roster.name, roster.botIds])
      if (request.current?.selection !== selection) {
        request.current = { selection, id: createNonSecureContextUuid() }
      }
      return { copyRequestId: request.current.id }
    }
  }
}

/** 同机成员选择支持复制时显示复选框，选择跨机成员后仍可取消已有勾选。 */
export function BotGroupCopyOption({
  enabled,
  supported,
  blocked,
  setEnabled,
  disabled
}: Pick<ReturnType<typeof useBotGroupCopy>, 'enabled' | 'supported' | 'blocked' | 'setEnabled'> & {
  disabled: boolean
}): React.JSX.Element | null {
  const t = useTranslate()
  return supported || enabled ? (
    <div className="flex items-start gap-2">
      <Checkbox
        id="bot-group-copy-members"
        checked={enabled}
        disabled={disabled}
        onCheckedChange={(value) => {
          // 无法复制跨主机成员时，仍允许取消已选模式。
          if (supported || value !== true) {
            setEnabled(value === true)
          }
        }}
      />
      <div className="grid gap-1">
        <Label htmlFor="bot-group-copy-members">
          {t('bots.groups.copyMembers', 'Create copies of the selected bots')}
        </Label>
        <p className="text-xs text-muted-foreground">
          {blocked
            ? t('bots.groups.copyNeedsHost', 'Select bots on one computer that supports copying.')
            : t(
                'bots.groups.copyMembersDetail',
                'Each copy starts with its own folder and empty history.'
              )}
        </p>
      </div>
    </div>
  ) : null
}
