import { expect, it, vi } from 'vitest'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { BotGroup } from '../../shared/bots/bot-group'
import { readBotGroupTokens } from './bot-group-tokens'

/** 构造会话所属的提供方 ID，模拟重连保留多个同一原生会话的链条记录。 */
function record(id: string, agent: 'claude' | 'codex', nativeId: string): AgentSessionRecord {
  const value = agentSessionRecordFixture(agentSessionLeaseFixture({ sessionId: id }))
  const template = value.providerHandleChain[0]
  const handle = { ...template.handle, agent, nativeId }
  return {
    ...value,
    provider: agent,
    providerHandleChain: [
      { ...template, handle },
      { ...template, handle, linkId: 'resume', origin: 'resumed' }
    ]
  }
}

// 按提供方 ID 统计，重连和同一席位重复索引不重复计费，也不借用工作区内其他会话的用量。
it('adds indexed group turns once and marks unsupported sessions as partial', async () => {
  const group: BotGroup = {
    id: 'test-group',
    hostId: 'local',
    name: 'Usage test',
    folder: 'group-usage-test',
    folderWorkspaceId: 'test-folder',
    revision: 1,
    createdAt: 1,
    replyMode: { kind: 'mentions' },
    members: [
      { botId: 'a', sessionId: 'a-main' },
      { botId: 'b', sessionId: 'b-main' },
      { botId: 'c', sessionId: 'c-main' }
    ],
    formerSessionIds: ['former']
  }
  const records = new Map([
    ['a-main', record('a-main', 'codex', 'native-a')],
    ['b-main', record('b-main', 'claude', 'native-b')],
    ['former', record('former', 'codex', 'native-a')],
    ['personal', record('personal', 'codex', 'personal-id')]
  ])
  // A 的代号只能查询一次，B 的 Claude 用量独立计数，C 尚无索引。
  const read = vi.fn(async (provider: 'claude' | 'codex') =>
    provider === 'codex' ? new Map([['native-a', 532]]) : new Map([['native-b', 100]])
  )
  await expect(
    readBotGroupTokens(group, undefined, { getRecord: (id) => records.get(id) ?? null }, read)
  ).resolves.toEqual({
    tokens: 632,
    partial: true,
    members: [
      { botId: 'a', tokens: 532, partial: false },
      { botId: 'b', tokens: 100, partial: false },
      { botId: 'c', tokens: null, partial: true }
    ]
  })
  expect(read.mock.calls).toEqual([
    ['codex', ['native-a']],
    ['claude', ['native-b']]
  ])
})
