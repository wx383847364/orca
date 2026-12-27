import { scanLocalWorkspaceFolderSize } from '../workspaces/space-analysis/workspace-space-local-scan'
import { createBotGroup } from './bot-group-create'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_SESSION_ATTACHMENTS_DIR_NAME } from '../../shared/agent-session/agent-session-attachments'
import { createBotOwnerMatcher } from '../../shared/bots/bot-homes'
import type { Bot } from '../../shared/bot-types'
import { normalizeFolderWorkspaces } from '../../shared/folder-workspaces/folder-workspaces'
import type { FolderWorkspace } from '../../shared/folder-workspaces/folder-workspace-types'
import type { ProjectGroup } from '../../shared/project/groups/project-group-types'
import type { WorktreeMeta } from '../../shared/worktree/meta-types'
import type { WorkspaceBotOwner } from '../../shared/worktree/types'
import type { RuntimeStore } from '../runtime/construction/runtime-store-contract'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { releaseBotHomeOwners } from '../runtime/workspaces/metadata/release-bot-home-owners'
import * as botChatSession from './bot-chat-session'
import { BotController } from './bot-controller'
import { deleteBotGroup } from './bot-group-membership'
import type { BotGroupRuntime } from './bot-group-runtime'
import { BotGroupStore } from './bot-group-store'
import { localBotHomeFilesystem } from './bot-home'
import {
  removeBotGroupHome,
  removeBotGroupHomeFolder,
  resolveBotGroupHomeFolder
} from './bot-home-workspace'
import type { BotItemBotActor } from './bot-items-input'
import { BotItemsStore } from './bot-items-store'
import * as botMailChat from './bot-mail-chat'
import { makeTestBot } from './bot.test-fixture'
import { BotSalvageStore, salvageFileIo, salvageStoreFile } from './bot-memory-salvage-store'
import { botOwnerOf } from './bot-workspace-place'
import { teammateTabListKey } from './team-share/teammate-rules'

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow test stubs supply only fields read by the unit under test.
const stub = <T>(value: unknown): T => value as T
const tempDirs: string[] = []
const disposables: { dispose: () => void }[] = []
const mkTemp = (p: string) => {
  const dir = mkdtempSync(join(tmpdir(), p))
  tempDirs.push(dir)
  return dir
}
const openDb = () => {
  const db = new OrchestrationDb(':memory:')
  disposables.push({ dispose: () => db.close() })
  return db
}

afterEach(() => {
  vi.restoreAllMocks()
  disposables.splice(0).forEach((d) => d.dispose())
  tempDirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})

describe('bot deletion & group cleanup invariants', () => {
  it('clears bot-items holds, owed attachments, open items, and PR watches atomically', () => {
    const store = BotItemsStore.open(':memory:')
    disposables.push(store)
    const upRoot = `/tmp/orca-uploads/${AGENT_SESSION_ATTACHMENTS_DIR_NAME}`
    const seed = (botId: string, pr: string, upId: string, s: string) => {
      const actor: BotItemBotActor = { kind: 'bot', botId, chatId: `c-${botId}` }
      const links = [
        { kind: 'dispatch' as const, ref: `d-${s}` },
        { kind: 'pr' as const, ref: pr },
        { kind: 'automation' as const, ref: `a-${s}` },
        { kind: 'file' as const, ref: `/w/${s}/a.ts` }
      ]
      const { uid } = store.add(
        {
          ownerBotId: botId,
          chatId: actor.chatId,
          source: { kind: 'home', title: null },
          title: botId,
          status: 'working',
          links
        },
        actor
      )
      store.ownerComment(uid, 'Att', { kind: 'owner' }, [
        { path: `${upRoot}/${upId}/a.png`, name: 'a.png', bytes: 10 }
      ])
      store.prWatchArm({
        botId,
        prSubject: pr,
        itemUid: uid,
        chatId: actor.chatId,
        lastEventId: 1,
        now: 100
      })
      return uid
    }
    const liveUp = '22222222-2222-4222-8222-222222222222'
    const deadUid = seed('bot-dead', 'acme/app#42', '11111111-1111-4111-8111-111111111111', 'dead')
    const liveUid = seed('bot-live', 'acme/app#99', liveUp, 'live')
    const q = {
      dispatches: ['d-dead', 'd-live'],
      prs: ['acme/app#42', 'acme/app#99'],
      automations: ['a-dead', 'a-live'],
      worktreePaths: ['/w/dead', '/w/live']
    }
    expect(store.forgetBot('bot-dead', 500)).toEqual({
      closedItems: 1,
      clearedOwedMail: 1,
      deletedPrWatches: true
    })
    expect(store.activeCleanupHolds(q)).toMatchObject({
      dispatches: ['d-live'],
      prs: ['acme/app#99'],
      automations: ['a-live'],
      heldWorktreePaths: ['/w/live']
    })
    expect(store.owedCommentAttachmentUploads(upRoot)).toEqual([liveUp])
    expect([
      store.prWatchByPr('acme/app#42').length,
      store.prWatchByPr('acme/app#99').length
    ]).toEqual([0, 1])
    expect([store.get(deadUid)?.status, store.get(liveUid)?.status]).toEqual([
      'canceled',
      'working'
    ])
  })

  it('removes group-<slug> folders on delete/rollback while preserving escapes, bot homes, and shared paths', async () => {
    const root = mkTemp('orca-bot-groups-')
    const botsRoot = join(root, 'bots')
    const dirs = [
      join(root, 'outside'),
      join(botsRoot, 'group-imposter'),
      join(botsRoot, 'group-shared')
    ]
    dirs.forEach((dir) => mkdirSync(dir, { recursive: true }))
    writeFileSync(join(dirs[1], 'bot.json'), '{"id":"bot-1"}')
    const homeFs = { botsRoot: () => botsRoot, filesystem: localBotHomeFilesystem }
    const fsDeps = {
      ...homeFs,
      getStore: () =>
        stub<RuntimeStore>({
          getFolderWorkspaces: () => [{ id: 'fw-other', folderPath: dirs[2], connectionId: null }],
          getRepos: () => []
        })
    }
    const boom = () => {
      throw new Error('disk_full')
    }
    expect(resolveBotGroupHomeFolder(botsRoot, '../outside')).toBeNull()
    expect(resolveBotGroupHomeFolder(botsRoot, 'not-a-group')).toBeNull()
    const rejected = await Promise.all(
      ['../outside', 'group-imposter', 'group-shared'].map((f) =>
        removeBotGroupHomeFolder(fsDeps, f, 'fw-deleted')
      )
    )
    expect(rejected).toEqual([false, false, false])
    await removeBotGroupHome(
      { deleteFolderWorkspace: () => Promise.resolve(), requireStore: boom, botHomeDeps: homeFs },
      { folderWorkspaceId: 'fw-deleted', folder: 'group-shared' }
    )
    expect(dirs.every((d) => existsSync(d))).toBe(true)

    const bot = stub<Bot>({
      id: 'bot-1',
      hostId: 'local',
      folderWorkspaceId: 'fw-nova',
      agent: 'codex'
    })
    const groupStore = new BotGroupStore(openDb().db)
    const deletedWs: string[] = []
    const deleteFolderWorkspace = (id: string) => Promise.resolve(void deletedWs.push(id))
    const noop = vi.fn()
    const ctrlStore = stub<RuntimeStore>({
      getBots: () => [bot],
      saveBot: noop,
      removeBot: noop,
      getProjectGroups: () => [{ id: 'pg-bots', name: 'Bots', parentPath: botsRoot }],
      createProjectGroup: noop,
      getFolderWorkspaces: () => [],
      getRepos: () => [],
      updateFolderWorkspace: noop,
      getSettings: () => ({ botsEnabled: true })
    })
    const mkFw = ({ folderPath }: { folderPath: string }) =>
      Promise.resolve(
        stub<FolderWorkspace>({ id: `fw-${folderPath.split('/').at(-1)}`, folderPath })
      )
    const controller = new BotController(
      stub({
        ...homeFs,
        getStore: () => ctrlStore,
        createFolderWorkspace: mkFw,
        deleteFolderWorkspace
      })
    )
    const home = await controller.createGroupHome('Ops Crew', 'codex')
    const groupDir = join(botsRoot, home.folder)
    expect(existsSync(groupDir)).toBe(true)
    const replyMode = { kind: 'mentions' as const }
    groupStore.put({
      id: 'grp-1',
      name: 'Ops Crew',
      hostId: 'local',
      revision: 1,
      ...home,
      members: [],
      replyMode,
      createdAt: 1
    })
    const runtime = {
      bots: controller,
      deleteFolderWorkspace,
      requireStore: () => ctrlStore,
      botHomeDeps: homeFs
    }
    const groupsRuntime = stub<BotGroupRuntime>({
      store: groupStore,
      queues: new Map(),
      changed: noop,
      untrackHomeFolderId: noop,
      runtime
    })
    await deleteBotGroup(groupsRuntime, 'grp-1')
    expect(deletedWs).toContain(home.folderWorkspaceId)
    expect(existsSync(groupDir)).toBe(false)

    vi.spyOn(botChatSession, 'startBotSession').mockResolvedValue('sess-member-1')
    vi.spyOn(botMailChat, 'closeMemberChat').mockResolvedValue(undefined)
    let createdDir = ''
    vi.spyOn(controller, 'createGroupHome').mockImplementationOnce(async (name, agent) => {
      const allocated = await BotController.prototype.createGroupHome.call(controller, name, agent)
      createdDir = join(botsRoot, allocated.folder)
      return allocated
    })
    vi.spyOn(groupStore, 'put').mockImplementationOnce(boom)
    await expect(
      createBotGroup(groupsRuntime, { name: 'Rollback Room', botIds: ['bot-1'] })
    ).rejects.toThrow('disk_full')
    expect(createdDir && existsSync(createdDir)).toBe(false)
  })

  // 同一个复制申请重试时复用成员，且原机器人的记忆没有泄露给副本。
  it('reuses independent group copies and keeps the source memory out', async () => {
    const botsRoot = mkTemp('orca-copy-group-')
    const source = makeTestBot({
      id: 'source',
      name: 'Reviewer',
      agent: 'codex',
      folder: 'reviewer',
      permissionMode: 'ask',
      launch: { model: 'test-model' }
    })
    const sourceHome = join(botsRoot, source.folder)
    mkdirSync(sourceHome)
    writeFileSync(join(sourceHome, 'bot.json'), JSON.stringify({ id: source.id }))
    writeFileSync(join(sourceHome, 'SOUL.md'), '# Reviewer\nReview changes independently.\n')
    writeFileSync(join(sourceHome, 'MEMORY.md'), 'Existing private history')
    const saved = new Map([[source.id, source]])
    const store = stub<RuntimeStore>({
      // 用记录映射模拟正常的保存和重读，覆盖复制位置的持久化依赖。
      getBots: () => [...saved.values()],
      saveBot: (bot: Bot) => saved.set(bot.id, bot),
      removeBot: (bot: Bot) => saved.delete(bot.id),
      updateFolderWorkspace: vi.fn(),
      getProjectGroups: () => [{ id: 'pg-bots', name: 'Bots', parentPath: botsRoot }],
      createProjectGroup: vi.fn(),
      getFolderWorkspaces: () => [],
      getRepos: () => [],
      getSettings: () => ({ botsEnabled: true })
    })
    const controller = new BotController(
      stub({
        getStore: () => store,
        botsRoot: () => botsRoot,
        filesystem: localBotHomeFilesystem,
        notifyBotsWritten: vi.fn(),
        createFolderWorkspace: ({ folderPath }: { folderPath: string }) =>
          Promise.resolve({ id: folderPath, folderPath }),
        deleteFolderWorkspace: vi.fn(),
        deleteBotAutomations: vi.fn()
      })
    )
    const groupId = '47acd966-aabe-44a6-98f2-2f90a08fcadc'
    const groupStore = new BotGroupStore(openDb())
    const groupRuntime = stub<BotGroupRuntime>({
      store: groupStore,
      queues: new Map(),
      changed: vi.fn(),
      runtime: {
        bots: controller,
        deleteFolderWorkspace: vi.fn(),
        requireStore: () => store,
        botHomeDeps: {
          botsRoot: () => botsRoot,
          filesystem: localBotHomeFilesystem,
          getStore: () => store
        }
      }
    })
    const startSession = vi
      .spyOn(botChatSession, 'startBotSession')
      .mockResolvedValue('new-session')
    const input = { name: 'Copied team', botIds: [source.id], copyRequestId: groupId }
    const [group, replay] = await Promise.all([
      createBotGroup(groupRuntime, input),
      createBotGroup(groupRuntime, input)
    ])
    expect(replay).toEqual(group)
    expect(groupStore.get(groupId)).toEqual(group)
    expect(startSession).toHaveBeenCalledTimes(1)
    await expect(createBotGroup(groupRuntime, { ...input, name: 'Other team' })).rejects.toThrow(
      'already used'
    )
    const copy = saved.get(group.members[0].botId)!
    expect(saved.size).toBe(2)
    expect(copy).toMatchObject({
      name: 'Reviewer 2',
      agent: 'codex',
      permissionMode: 'ask',
      launch: { model: 'test-model' },
      chatSessionId: null
    })
    expect(copy.folder).not.toBe(source.folder)
    expect(readFileSync(join(botsRoot, copy.folder, 'SOUL.md'), 'utf8')).toBe(
      '# Reviewer\nReview changes independently.\n'
    )
    expect(readFileSync(join(botsRoot, copy.folder, 'MEMORY.md'), 'utf8')).not.toContain(
      'Existing private history'
    )
    expect(saved.get(source.id)).toEqual(source)

    const failedId = 'd7ffb6ff-2da1-4951-9d16-40d8e02d88a8'
    vi.spyOn(botMailChat, 'closeMemberChat').mockResolvedValue(undefined)
    // 模拟写群记录失败，已经分配的第二套副本应清理，之前写入的群和源成员应保留。
    vi.spyOn(groupStore, 'put').mockImplementationOnce(() => {
      throw new Error('disk_full')
    })
    await expect(
      createBotGroup(groupRuntime, { ...input, copyRequestId: failedId })
    ).rejects.toThrow('disk_full')
    expect([...saved.keys()]).toEqual([source.id, copy.id])
    expect(groupStore.list()).toEqual([group])
  })

  // 目录统计只读当前目录，符号链接所指文件以及不可读目录不会计入合计。
  it('keeps workspace folder scans within the requested directory', async () => {
    const root = mkTemp('orca-bot-storage-')
    const home = join(root, 'home')
    mkdirSync(home)
    writeFileSync(join(root, 'outside'), Buffer.alloc(2_000_000))
    writeFileSync(join(home, 'inside'), Buffer.alloc(50_000))
    if (process.platform !== 'win32') {
      symlinkSync(join(root, 'outside'), join(home, 'link'))
      symlinkSync(home, join(root, 'root-link'), 'dir')
      await expect(
        scanLocalWorkspaceFolderSize(join(root, 'root-link'), new AbortController().signal)
      ).resolves.toBeNull()
    }
    const size = await scanLocalWorkspaceFolderSize(home, new AbortController().signal)
    expect(size).toBeGreaterThanOrEqual(50_000)
    expect(size).toBeLessThan(100_000)
    await expect(
      scanLocalWorkspaceFolderSize(join(root, 'missing'), new AbortController().signal)
    ).resolves.toBeNull()
  })

  it('releases handed-over vs created botOwner stamps safely for local, remote, and legacy callers', () => {
    const own = (installationId: string, botId: string, how: 'created' | 'handed-over') =>
      ({ installationId, botId, how }) satisfies WorkspaceBotOwner
    const [deadC, deadH, remC, liveC] = [
      own('i-loc', 'b-dead', 'created'),
      own('i-loc', 'b-dead', 'handed-over'),
      own('i-rem', 'b-rem', 'created'),
      own('i-loc', 'b-live', 'created')
    ]
    const metas: Record<string, WorktreeMeta> = {
      'r::/c': stub({ instanceId: '1', hostId: 'local', botOwner: deadC }),
      'r::/h': stub({ instanceId: '2', hostId: 'local', botOwner: deadH }),
      'r::/r': stub({ instanceId: '3', hostId: 'local', botOwner: remC }),
      'r::/l': stub({ instanceId: '4', hostId: 'local', botOwner: liveC })
    }
    const f0: FolderWorkspace = stub({
      id: 'fh',
      projectGroupId: 'pg-1',
      name: 'H',
      folderPath: '/h',
      connectionId: null,
      botOwner: deadH
    })
    const store = stub<RuntimeStore>({
      getBots: () => [{ id: 'b-live', folderWorkspaceId: 'fw-live' }],
      getAllWorktreeMeta: () => metas,
      getWorktreeMeta: (id: string) => metas[id],
      setWorktreeMeta: (t: { id: string }, u: Partial<WorktreeMeta>) =>
        (metas[t.id] = { ...metas[t.id], ...u }),
      getFolderWorkspaces: () => [f0],
      updateFolderWorkspace: (_id: string, u: { botOwner?: WorkspaceBotOwner }) =>
        Object.assign(f0, { botOwner: u.botOwner })
    })
    const loc = { ownInstallationId: 'i-loc' }
    expect(releaseBotHomeOwners({ store, ...loc })).toEqual([])
    expect(releaseBotHomeOwners({ store, botId: 'b-dead', remote: true, ...loc })).toEqual([])
    expect(metas['r::/h'].botOwner).toEqual(deadH)

    releaseBotHomeOwners({ store, botId: 'b-dead', ...loc })
    expect([metas['r::/h'].botOwner, f0.botOwner]).toEqual([undefined, undefined])
    expect(metas['r::/l'].botOwner).toEqual(liveC)
    expect(metas['r::/c'].botOwner).toEqual({ ...deadC, released: true })

    expect(botOwnerOf(store, { workspaceId: 'r::/r' }, loc)).toEqual({ kind: 'bot', ...remC })
    const remReq = { store, homeInstallationId: 'i-rem', botId: 'b-rem', remote: true, ...loc }
    releaseBotHomeOwners(remReq)
    const releasedRem = { ...remC, released: true as const }
    expect(metas['r::/r'].botOwner).toEqual(releasedRem)
    expect(botOwnerOf(store, { workspaceId: 'r::/r' }, loc)).toBeNull()
    const match = createBotOwnerMatcher([
      { botId: 'b-rem', hostId: 'local', installationId: 'i-rem' }
    ])
    expect(match({ botOwner: metas['r::/r'].botOwner, hostId: 'local' })).toBeUndefined()
    const pg = stub<ProjectGroup>({ id: 'pg-1', name: 'D', parentPath: '/w', connectionId: null })
    expect(
      normalizeFolderWorkspaces([{ ...f0, botOwner: releasedRem }], [pg])[0]?.botOwner
    ).toEqual(releasedRem)
  })

  it('forgets salvage entries and prunes orchestration acts-for (via index) + settled read requests', async () => {
    const file = salvageStoreFile(mkTemp('orca-salvage-'))
    const io = salvageFileIo(() => file)
    const salvage = new BotSalvageStore(io)
    await salvage.recordMoved('b-dead', '2026-12', ['- old'], 100)
    await salvage.recordMoved('b-live', '2026-12', ['- live'], 100)
    await salvage.forget('b-dead')
    expect(Object.keys((await salvage.get('b-dead')).sources)).toHaveLength(0)
    expect(Object.keys((await new BotSalvageStore(io).get('b-live')).sources)).toHaveLength(1)

    const db = openDb()
    const owner = { actsFor: [{ kind: 'owner' as const }] }
    const prefix = teammateTabListKey({ botId: 'b-dead', accountId: '' })
    db.recordBotConversationActsFor('s-dead', owner)
    db.recordBotConversationActsFor('s-mate', { ...owner, listHolder: `${prefix}a1` })
    db.recordBotConversationActsFor('s-live', owner)

    const admit = (id: string, toBotId: string, purpose: 'handoff' | 'question') =>
      db.admitBotRequest({
        rootKey: id,
        fromBotId: 'b-live',
        toBotId,
        purpose,
        depth: 1,
        record: '{}',
        message: { id, from: 'a', to: 'b', subject: id, body: id }
      })
    const taker = { kind: 'session' as const, sessionId: 's' }
    const settled = (id: string, toBotId: string, outcome: 'dropped' | 'answered') => {
      admit(id, toBotId, 'handoff')
      db.markAsRead([id], taker)
      db.recordBotRequestOutcome(id, outcome)
    }
    settled('m-settled', 'b-dead', 'dropped')
    settled('m-reply', 'b-dead', 'dropped')
    db.insertMessage({ id: 'n', from: 'o', to: 'g', subject: 'd', body: 'd', threadId: 'm-reply' })
    admit('m-open', 'b-dead', 'question')
    settled('m-live', 'b-other', 'answered')

    const plan = db.db
      .prepare(
        'EXPLAIN QUERY PLAN DELETE FROM bot_conversation_acts_for WHERE list_holder >= ? AND list_holder < ?'
      )
      .all(
        prefix,
        `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`
      )
    expect(
      plan.some((r) => String(r.detail).includes('idx_bot_conversation_acts_for_list_holder'))
    ).toBe(true)

    const delArgs = { sessionIds: ['s-dead'], listHolderPrefix: prefix }
    expect(db.deleteBotConversationActsFor(delArgs)).toBe(2)
    expect(
      db.getBotConversationActsFor('s-dead') ?? db.getBotConversationActsFor('s-mate')
    ).toBeUndefined()
    expect(db.getBotConversationActsFor('s-live')).toBeDefined()
    expect(db.pruneSettledBotRequests('b-dead')).toBe(1)
    expect(db.getBotRequest('m-settled') ?? db.getBotRequestOutcome('m-settled')).toBeNull()
    expect(['m-reply', 'm-open', 'm-live'].every((id) => Boolean(db.getBotRequest(id)))).toBe(true)
  })
})
