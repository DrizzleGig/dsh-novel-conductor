// dsh-novel-conductor — 故事总控
//
// 只读兄弟插件的服务，不写任何兄弟账本；自己的状态只写
// <workspace>/.dsh-novel-conductor/books/<bookId>/runs/<runId>/。
// 每一步的“完成”必须由宿主 tools/result 收据 + 服务回查证明。

import { toolDefinitions } from './lib/tools.js'
import { findActiveRun, normalizeCwd } from './lib/run-store.js'
import { flushPending, getRunStatus, statusView } from './lib/run-machine.js'
import { activeRunOf, clearRun, noteRun } from './lib/session.js'
import { drainRaw, enqueueRaw } from './lib/receipt-bus.js'
import { createScopeManager } from './lib/scope-manager.js'
import { readPanel } from './lib/panel.js'
import { acquireLock, LockError, lockStatus } from './lib/locks.js'
import { assertPathInside, canonicalPath, checkBookArgs } from './lib/scope.js'
import { isManagedTool, isWriteTool } from './lib/effects.js'
import { readFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

// Resolve paths using the same base as the executing tool. Voice resolves
// against the host process, so require an absolute path for that adapter.
async function checkedFileHash(exec, run) {
  const args = exec.arguments
  if (!run?.chapter?.path || run.currentStep !== 'verify' || (typeof args?.text === 'string' && args.text.trim())) return null
  try {
    const file = join(run.cwd, run.chapter.path)
    const voice = exec.name === 'voice_check'
    const target = voice ? args.path : exec.name === 'fic_check'
      ? resolve(args.root, args.file) : resolve(args.dir, args.path)
    if (!isAbsolute(target) || canonicalPath(target) !== canonicalPath(file)) return null
    await assertPathInside(run.cwd, file)
    const algorithm = voice ? 'sha1' : 'sha256'
    return algorithm + ':' + createHash(algorithm).update(await readFile(file)).digest('hex')
  } catch {
    return null
  }
}

/** 会话键：DSH 里 agent.id 就是 session id，但两种形态都接受。 */
const sessionKeyOf = (agent) => {
  const id = agent?.session?.id ?? agent?.id
  return typeof id === 'string' && id ? id : null
}

export const inject = ['tools', 'commands', 'workingDirectory', 'agents']

const SKILL = {
  name: 'novel-conductor',
  description: '故事总控：一章先做什么、后做什么。它排 runbook、校验每一步的真实收据、在需要作者拍板时停下；同时负责书身份隔离、每书写锁和第三方工具/插件网关。它不写正文、不改 beat/fade/voice 的账本。当作者要“按流程写一章”“把这一章走完”“看看现在卡在哪一步”“调用外部写作插件”时使用。',
  whenToUse: '要开始/继续/收尾一章、上一章写完要沉淀、作者拍板后要继续、或者要判断当前 run 卡在哪一步时。',
  source: 'runtime',
  content: [
    '# 故事总控（dsh-novel-conductor）',
    '',
    '## 一句话',
    '',
    '谁上场、什么时候上，它排；戏怎么走，你定。它只排步骤、校验收据、在作者拍板时停下。',
    '',
    '## 隔离与绑定（先看）',
    '',
    '- 一个工作区通常一本书：首次 `/cue scope init <书名>` 或 `cue_scope({action:"init", book})`。',
    '- 多书工作区：`/cue scope bind <书名>`（或 `cue_scope bind`）后，本会话才绑定到其中一本；未绑定时不要写正文。',
    '- 当前会话只看得见、写得进绑定的书；传另一本的 `book`/`dir` 会被拒绝。',
    '- 写工具会取每书锁；锁被占用时不要绕开，先 `cue_locks({action:"status"})` 查看。',
    '',
    '## 一章的 runbook（不能跳步）',
    '',
    '- **前置**：作者先 `/cue on`（或点会话头「故事总控」开关）。关着时 `cue_*` 不可见，也不调度任何兄弟插件；',
    '  开着时即使 beat / fade / voice / fanfic 自己的开关是关的，本会话也能调用它们的工具（不改它们的持久偏好）。',
    '',
    '1. `cue_run({action:"start", book, chapter, required_capabilities})`：装配上下文与能力矩阵。',
    '   - 如果预检 blocked，补齐所缺能力后重新 start。blocked 是终态，不能 resume。',
    '   - `required_capabilities` 只写这次任务**真的要用**的能力：原创长篇一般不写 `fanfic`——不写就完全不会去读同人项目。',
    '   - 写同人/改编时才写 `"fanfic"`；工作区里有两个以上同人项目时还要给 `fanfic_project`（目录名，如 `douluo`），否则会明确报歧义而不是猜一本。',
    '   - 如果返回 `state:"awaiting_author"`，说明 beat 还有待拍板决策。先请作者在 beat 里拍板，再 `cue_run({action:"resume"})`，不要直接写正文。',
    '   - 看当前可用插件/工具：`cue_tools({query})`；调未适配工具：`cue_call({tool,args})`。网关会注入 `book`/`bookId`/`dir` 并落收据；未声明状态的第三方工具默认拒绝。',
    '2. 先在对话中完整展示正文，再落稿。分段续写时，先登记开场并用 beat_plan 扫描，遇到岔路等作者确认。全文保存后提交 `cue_step({runId, stepId:"write", artifact:{path,chars,sha1}})`。',
    '3. 调 `beat_segment`，再 `cue_step({runId, stepId:"segment", artifact:{artifactId}})`。conductor 会从宿主收据里找 `beat_segment`，并用 `novelBeat.getArtifact` 回查；没有收据会记 `claimed`。',
    '   - 零决策章在 verify 之前先调 beat_plan，传 beats:[]、reason、dir、book、chapter 和最终稿 path 或 text。',
    '   - beat_verify 和 voice_check 都要检查登记的全文，带 book、chapter、dir。voice_check 用 action:lint 和 text 或正文绝对路径。',
    '4. 调 `beat_verify`（以及需要的 `voice_check`），再 `cue_step({runId, stepId:"verify"})`。`beat_verify` 必须 `verified:true`；`ok:true` 不等于通过。',
    '   - 需要 fanfic 时调 `fic_check({root, project, chapter, text, source:"canon"})`。传登记的完整正文或用 file 指向登记文件。需 pass:true 和整数 revision。',
    '   - `fic_check` 的 `status:"completed"` 只表示执行成功，`pass` 才是内容结论；作者已忽略（waiver）的条目在服务端已应用，不要自己再过滤。',
    '5. 调 `memo_digest`，再 `cue_step({runId, stepId:"digest"})`。conductor 会回读 fade 的 revision。',
    '6. `cue_step({runId, stepId:"close"})`：所有必需步骤 done 且 verified 才能收尾。',
    '',
    '## 硬规矩',
    '',
    '- 每一步的完成必须有工具收据或文件证据；模型自述“我写完了”不算。',
    '- fanfic 只在同人/改编任务里出现：`required_capabilities` 不带它时，conductor 连同人项目都不读（矩阵里是 `reason:"not-required"`）。',
    '- `claimed` 不是 verified：close 会拒绝。不要把 claimed 说成完成。',
    '- `segment` 的收据必须和 `getArtifact` 回查一致；旧收据的 revision 可以小于当前账本 revision，不要求相等。',
    '- `beat_verify` 失败仍可能 `ok:true`，只看 `verified === true`（或结构化 `pass`）。',
    '- `fic_check` 只认 `pass === true` 且 `source === "canon"`；夹具（`source:"fixture"`）的通过不算数。',
    '- 一个会话同一时间只允许一个活动 run；不要绕开 `cue_run start` 直接写兄弟账本。',
    '- conductor 不写 beat/fade/voice 的任何账本，也不把它们的正文/简报抄进 run.json。',
    '',
    '## 查看与中止',
    '',
    '- `cue_status({view:"sheet"})` 看当前步骤/等待/预算/能力矩阵；`view:"steps"` 看完整步骤；`view:"runbook"` 看阶段与技能计划。',
    '- `cue_locks({action:"status"})` 看写锁；`/cue status`、`/cue abort [runId]` 是宿主命令，给作者用。',
  ].join('\n'),
}

export async function apply(ctx) {
  const workingDirectory = ctx.get('workingDirectory')
  const commands = ctx.get('commands')
  const skills = ctx.get('skills')
  const agents = ctx.get('agents')
  const scope = createScopeManager(ctx)
  const agentDirs = new Map()
  const checkedFiles = new WeakMap()

  async function restoreRun(agent) {
    const binding = await scope.ensure(agent)
    if (!binding) return
    const run = await findActiveRun(binding.workspace, agent.id, binding.bookId)
    if (run) noteRun(run)
    else clearRun(agent.id)
  }
  const skillDisposers = new Map()
  const gatedAgents = new Set()
  const guardDisposers = new Map()
  const offRestrictions = new Map()
  const controlled = name => name.startsWith('cue_') || isManagedTool(name)

  // DSH 0.3 ignores register's legacy "when". Only mask this agent's
  // inherited tools. A guard also covers late registrations and queued calls.
  function syncVisibility(agent) {
    if (isDriving(sessionKeyOf(agent))) {
      offRestrictions.get(agent.id)?.()
      offRestrictions.delete(agent.id)
      return
    }
    const tools = agent.ctx?.get?.('tools')
    if (offRestrictions.has(agent.id) || !tools?.restrict) return
    const names = tools.names?.(agent)?.restrictable ?? tools.getAll?.(agent)?.map(tool => tool.name)
    if (!names) return
    const deny = [...names].filter(controlled)
    if (deny.length) offRestrictions.set(agent.id, tools.restrict({ deny }))
  }
  const restrictedAgents = new Set()
  const MULTI_BOOK_DENY = ['session_search', 'session_trace', 'session_event_search', 'session_event_read', 'session_event_trace', 'list_agents']

  const registerSkillFor = (agent) => {
    const scoped = agent?.ctx
    // 不要读 scoped.skills：真实 Cordis 会抛 “cannot get property 'skills'
    // without inject”。只能用 get() 取服务。
    const target = scoped?.get?.('skills') ?? null
    if (target?.register) {
      const dispose = target.register(SKILL)
      return typeof dispose === 'function' ? dispose : () => {}
    }
    if (!scoped && skills?.register) return skills.register(SKILL)
    return () => {}
  }

  const lockFailure = (message) => ({
    isError: true,
    error: { name: 'ConductorLockError', code: 'lock-denied', message },
    content: [{ type: 'text', text: message }],
  })

  async function restrictMultiBook(agent) {
    if (!agent?.id || restrictedAgents.has(agent.id)) return
    const cwd = await scope.cwdFor(agent)
    if (!cwd) return
    const identity = await scope.identityFor(cwd)
    if (identity.kind !== 'multi') return
    const tools = agent.ctx?.get?.('tools') ?? null
    if (typeof tools?.restrict !== 'function') return
    tools.restrict({ deny: MULTI_BOOK_DENY })
    restrictedAgents.add(agent.id)
  }

  function installAgentGates(agent) {
    if (!agent?.ctx || gatedAgents.has(agent.id)) return
    const tools = agent.ctx.get?.('tools') ?? null
    try {
      if (typeof tools?.guard === 'function') {
        const dispose = tools.guard((exec) => {
          if (controlled(exec.name) && !isDriving(sessionKeyOf(exec.agent ?? agent))) {
            return { reason: '故事总控未开启，请先 /cue on', info: { name: 'ConductorScopeError', code: 'conductor-off' } }
          }
          const binding = scope.get(agent)
          if (!binding) {
            return isManagedTool(exec.name)
              ? { reason: '当前会话还没有绑定书；先 /cue scope bind <book>', info: { name: 'ConductorScopeError', code: 'unbound-book' } }
              : undefined
          }
          if (!isManagedTool(exec.name)) return undefined
          const bad = checkBookArgs(exec.arguments, binding)
          if (bad) return { reason: bad.message, info: { name: 'ConductorScopeError', code: bad.code } }
          const project = exec.arguments?.project
          if (exec.name.startsWith('fic_') && (project == null || project === '')) {
            return { reason: '同人工具直调必须显式传 project；或改用 cue_call 由网关注入', info: { name: 'ConductorScopeError', code: 'unbound-project' } }
          }
          if (typeof project === 'string' && project) {
            const run = activeRunOf(agent.id)
            const known = run?.fanficProject ?? run?.capabilityMatrix?.fanfic?.project ?? null
            // run 尚未声明 fanfic 项目时，允许作者/模型显式指定一次；只有与已声明项目
            // 不一致才拒绝。否则 cue_run schema 缺 fanfic_project 的旧 run 会永久死锁。
            if (known && project !== known) {
              return { reason: `project 与当前 run 的同人项目不一致：${project}`, info: { name: 'ConductorScopeError', code: 'cross-project' } }
            }
          }
          return undefined
        })
        if (typeof dispose === 'function') guardDisposers.set(agent.id, dispose)
      }
      syncVisibility(agent)
      if (typeof agent.ctx.on !== 'function') return
      agent.ctx.on('tools/pre-execute', async (exec, next) => {
        if (!isDriving(sessionKeyOf(agent))) return next()
        try {
          const binding = scope.get(agent)
          if (!binding) {
            if (['write', 'edit'].includes(exec.name)) {
              const cwd = await scope.cwdFor(agent)
              const identity = cwd ? await scope.identityFor(cwd) : { kind: 'none' }
              if (identity.kind === 'multi') {
                return { kind: 'deny', reason: '多书工作区尚未绑定书；先 /cue scope bind <book>', info: { name: 'ConductorScopeError', code: 'unbound-book' } }
              }
            }
            return next()
          }
          if (['write', 'edit'].includes(exec.name)) {
            const currentCwd = await scope.cwdFor(agent)
            const identity = currentCwd ? await scope.identityFor(currentCwd) : { kind: 'none' }
            if (identity.kind === 'multi') {
              return { kind: 'deny', reason: '同工作区多书写正文尚未开放；请一书一工作区', info: { name: 'ConductorScopeError', code: 'multi-book-write' } }
            }
            const target = exec.arguments?.file_path ?? exec.arguments?.path
            if (typeof target === 'string' && target) {
              const abs = isAbsolute(target) ? target : join(binding.workspace, target)
              await assertPathInside(binding.workspace, abs)
            }
          }
        } catch (error) {
          return {
            kind: 'deny',
            reason: error?.code === 'path-outside-book' ? error.message : `路径校验失败：${String(error?.message ?? error)}`,
            info: { name: 'ConductorScopeError', code: error?.code === 'path-outside-book' ? 'path-outside-book' : 'path-check-failed' },
          }
        }
        return next()
      })
      agent.ctx.on('tools/execute', async (exec, next) => {
        if (!isDriving(sessionKeyOf(agent))) return next()
        const binding = scope.get(agent)
        if (!binding) return next()
        const run = activeRunOf(agent.id)
        if (['voice_check', 'beat_verify', 'fic_check'].includes(exec.name) &&
            (exec.arguments?.path || exec.arguments?.file)) {
          const before = await checkedFileHash(exec, run)
          const result = await next()
          if (before && before === await checkedFileHash(exec, run)) checkedFiles.set(exec.token ?? exec, before)
          return result
        }
        if (!isWriteTool(exec.name)) return next()
        const flowId = run?.runId ?? `adhoc-${agent.id}`
        let lease
        try {
          lease = await acquireLock({
            cwd: binding.workspace,
            bookId: binding.bookId,
            flowId,
            ownerToken: randomUUID(),
            generation: Number(run?.generation ?? 1),
            resource: 'book-write',
          })
        } catch (error) {
          if (error instanceof LockError) return lockFailure(error.message)
          throw error
        }
        try {
          return await next()
        } finally {
          await lease.release().catch(() => {})
        }
      })
      gatedAgents.add(agent.id)
    } catch {
      // 安装未完成时允许在下次绑定或开启时重试。
    }
  }

  // ── 接管开关（v0.1.3）：开 = 本会话由故事总控调度本系列四个插件 ──────────────
  // 语义：关着时 cue_* 不可见、不调度任何兄弟；开着时即使兄弟自己的开关关着，
  // 它们的工具也会对本会话可见（beat 的 L1 技能同样补上），但**不改兄弟的持久偏好**。
  const driving = new Set()
  const driveListeners = new Set()
  const isDriving = (sessionId) => typeof sessionId === 'string' && driving.has(sessionId)
  const emitDrive = (event) => {
    for (const listener of [...driveListeners]) {
      try {
        listener(event)
      } catch {
        // 订阅者自己的异常不能影响开关本身。
      }
    }
    // 跨插件广播：兄弟插件可能比 conductor 先加载，所以不走服务引用。
    try {
      ctx.emit?.('novel-conductor/drive', event)
    } catch {
      // 没有事件总线就只靠服务门（isDriving）。
    }
  }
  const setDriving = async (agent, on) => {
    const sessionId = sessionKeyOf(agent)
    if (!sessionId) return null
    const was = driving.has(sessionId)
    if (on) {
      driving.add(sessionId)
      await restoreRun(agent).catch(() => null)
      installAgentGates(agent)
      await restrictMultiBook(agent).catch(() => null)
      if (!skillDisposers.has(sessionId)) skillDisposers.set(sessionId, registerSkillFor(agent))
    } else {
      driving.delete(sessionId)
      drainRaw(agent.id)
      const dispose = skillDisposers.get(sessionId)
      skillDisposers.delete(sessionId)
      try { dispose?.() } catch { /* 技能已随 agent 释放 */ }
    }
    syncVisibility(agent)
    if (was !== on) emitDrive({ sessionId, driving: on, agent: agent ?? null })
    return { sessionId, changed: was !== on, driving: on }
  }
  const onDriveChange = (listener) => {
    if (typeof listener !== 'function') return () => {}
    driveListeners.add(listener)
    return () => driveListeners.delete(listener)
  }

  // 插件被停用/卸载时把接管广播成「关」：兄弟插件按独立开关恢复工具、restrict、技能与 guard。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const release of offRestrictions.values()) release?.()
      offRestrictions.clear()
      for (const release of guardDisposers.values()) release()
      guardDisposers.clear()
      for (const sessionId of [...driving]) {
        driving.delete(sessionId)
        emitDrive({ sessionId, driving: false, agent: null })
      }
    })
  }

  for (const definition of toolDefinitions({ ctx, scope })) {
    // when 每个模型步骤只求值一次；真实调用一定带 toolCallId，用它把「步骤中途关掉开关后
    // 尚未开始执行」的调用拦下来（已经开始的按 run-machine 的收尾规则处理）。
    const guarded = {
      ...definition,
      async execute(args = {}, exec = {}) {
        const callId = exec?.toolCallId ?? exec?.callId
        if (callId && !isDriving(sessionKeyOf(exec?.agent))) {
          return {
            ok: false,
            code: 'conductor-off',
            message: '故事总控没开（/cue on）；本会话不调度任何兄弟插件。',
          }
        }
        return definition.execute(args, exec)
      },
    }
    ctx.effect(() => ctx.tools.register(guarded, {
      when: (context) => isDriving(sessionKeyOf(context?.agent)),
    }))
  }

  // 只读服务：给兄弟插件问「这个会话是不是被故事总控接管了」。
  if (typeof ctx.provide === 'function') {
    ctx.effect(() => ctx.provide('novelConductor', {
      service_version: 1,
      readOnly: true,
      version: VERSION,
      identity() {
        return {
          plugin: 'dsh-novel-conductor',
          version: VERSION,
          service_version: 1,
          readOnly: true,
          capabilities: ['conductor.drive', 'conductor.panel'],
        }
      },
      /** 这个会话是否由故事总控调度（兄弟插件在工具门里 OR 它）。 */
      isDriving,
      async panel(agent) {
        const cwd = workingDirectory?.get
          ? await workingDirectory.get(agent.session ?? agent)
          : await scope.cwdFor(agent)
        return readPanel(agent, cwd, scope.get(agent))
      },
      /** 订阅接管状态：({ sessionId, driving, agent }) => void，返回取消订阅。 */
      onDriveChange,
    }))
  }

  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('agent/created', async ({ agent } = {}) => {
      try {
        await restoreRun(agent)
        installAgentGates(agent)
        await restrictMultiBook(agent).catch(() => null)
      } catch {
        // 绑定失败不阻塞会话创建；工具门仍然按 scope.get 拒绝创作工具。
      }
    }))
  }

  async function dirFor(agent) {
    if (!agent?.id) return null
    if (agentDirs.has(agent.id)) return agentDirs.get(agent.id)
    if (!workingDirectory?.ensure) return null
    try {
      const dir = await workingDirectory.ensure(agent)
      const cwd = normalizeCwd(dir)
      agentDirs.set(agent.id, cwd)
      return cwd
    } catch {
      return null
    }
  }

  async function onToolResult(exec, result) {
    const agentId = exec?.agent?.id
    const run = activeRunOf(agentId)
    if (!run || !enqueueRaw(exec, result, checkedFiles.get(exec.token ?? exec))) return
    // flushPending serializes each run. A concurrent abort can invalidate this event.
    await flushPending(ctx, run.cwd, run.runId, agentId, run.bookId).catch(error => {
      if (error?.code !== 'run-changed') ctx.logger?.warn?.('conductor receipt: ' + error.message)
    })
  }

  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('tools/result', (exec, result) => onToolResult(exec, result)))
    ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => {
      const sessionId = sessionKeyOf(agent)
      if (sessionId && driving.delete(sessionId)) emitDrive({ sessionId, driving: false, agent: null })
      const dispose = skillDisposers.get(sessionId)
      skillDisposers.delete(sessionId)
      try { dispose?.() } catch { /* Agent already disposed. */ }
      drainRaw(agent?.id)
      scope.clear(agent)
      gatedAgents.delete(agent?.id)
      guardDisposers.delete(agent?.id)
      offRestrictions.delete(agent?.id)
      restrictedAgents.delete(agent?.id)
      agentDirs.delete(agent?.id)
      clearRun(agent?.id)
    }))
  }

  if (commands?.register) {
    ctx.effect(() => commands.register({
      name: 'cue',
      description: '故事总控：/cue on、/cue off、/cue scope [init|add|bind|status] [book]、/cue locks [status|break] [resource]、/cue status、/cue abort [runId]',
      input: { hint: 'on | off | scope [init|add|bind|status] [book] | locks [status|break] [resource] | status | abort [runId]' },
      handler: async (invocation) => {
        const agent = invocation?.agent
        const raw = String(invocation?.rawInput ?? '').trim().replace(/^\/?cue\b/i, '').trim()
        const [action, runId] = raw.split(/\s+/).filter(Boolean)
        const verb = action ?? 'status'

        if (verb === 'locks') {
          const rest = raw.split(/\s+/).filter(Boolean).slice(1)
          const sub = String(rest[0] ?? 'status').toLowerCase()
          const resource = rest[1] && !rest[1].startsWith('--') ? rest[1] : 'book-write'
          const binding = scope.get(agent)
          const cwd = activeRunOf(agent?.id)?.cwd ?? await scope.cwdFor(agent) ?? await dirFor(agent)
          if (!cwd) return { kind: 'error', text: '拿不到当前工作区，无法查看写锁。' }
          if (binding && normalizeCwd(cwd) !== normalizeCwd(binding.workspace)) {
            return { kind: 'error', text: `当前会话绑定的是 ${binding.workspace}，不能操作 ${cwd} 的锁。` }
          }
          try {
            if (sub === 'status') {
              const status = await lockStatus(cwd, resource)
              return { kind: 'success', text: `锁 ${status.resource}：${status.state}${status.owner ? ` · ${status.owner.flowId}` : ''}` }
            }
            if (sub === 'break') {
              const { breakLock } = await import('./lib/locks.js')
              const result = await breakLock(cwd, resource, { force: rest.includes('--force') })
              return { kind: 'success', text: result.broken ? `已清理锁 ${resource}（原状态 ${result.state}）。` : `锁 ${resource} 本来就不存在。` }
            }
            return { kind: 'error', text: '用法：/cue locks [status|break] [resource] [--force]' }
          } catch (error) {
            return { kind: 'error', text: String(error?.message ?? error) }
          }
        }

        if (verb === 'scope') {
          const rest = raw.split(/\s+/).filter(Boolean).slice(1)
          const sub = String(rest[0] ?? 'status').toLowerCase()
          const book = raw.replace(/^scope\s+\S+\s*/i, '').trim() || undefined
          const cwd = await scope.cwdFor(agent) ?? await dirFor(agent)
          if (!cwd) return { kind: 'error', text: '拿不到当前工作区，无法处理书身份。' }
          try {
            if (sub === 'init') {
              const binding = await scope.init(agent, cwd, { book })
              installAgentGates(agent)
              return { kind: 'success', text: `已初始化《${binding.book}》（${binding.bookId}）。` }
            }
            if (sub === 'add') {
              const identity = await scope.add(agent, cwd, { book })
              return { kind: 'success', text: `已加入《${book}》；当前工作区共 ${identity.kind === 'multi' ? identity.books.length : 1} 本。` }
            }
            if (sub === 'bind') {
              const binding = await scope.select(agent, cwd, book)
              installAgentGates(agent)
              await restrictMultiBook(agent).catch(() => null)
              return { kind: 'success', text: `本会话已绑定《${binding.book}》（${binding.bookId}）。` }
            }
            if (sub === 'status') {
              const identity = await scope.identityFor(cwd)
              const binding = scope.get(agent)
              return {
                kind: 'success',
                text: [
                  `工作区：${cwd}`,
                  `身份：${identity.kind}${identity.kind === 'multi' ? `（${identity.books.map((item) => item.book).join(' / ')}）` : ''}`,
                  `本会话：${binding ? `《${binding.book}》 ${binding.bookId}` : '未绑定'}`,
                ].join('\n'),
              }
            }
            return { kind: 'error', text: '用法：/cue scope init|add|bind|status [book]' }
          } catch (error) {
            return { kind: 'error', text: String(error?.message ?? error) }
          }
        }

        // 开关不需要工作区：先处理，免得没有 run 的会话切不了。
        if (verb === 'on' || verb === 'off') {
          const result = await setDriving(agent, verb === 'on')
          if (!result) return { kind: 'error', text: '拿不到当前会话，无法切换故事总控。' }
          const binding = scope.get(agent)
          if (verb === 'on') {
            return {
              kind: 'success',
              text: `故事总控已开启${binding ? `：本会话绑定《${binding.book}》` : '（当前工作区尚未绑定书，多书工作区请先 /cue scope bind <book>）'}。`
                + '本会话可以调度 beat / fade / voice / fanfic；它们自己的开关保持原样（不改持久偏好）。',
            }
          }
          return {
            kind: 'success',
            text: '故事总控已关闭：不再调度任何本系列插件，cue_* 从本会话移除；'
              + '各插件自己的开关、账本和持久偏好都没有动。',
          }
        }

        const binding = scope.get(agent)
        const cwd = activeRunOf(agent?.id)?.cwd ?? await scope.cwdFor(agent) ?? await dirFor(agent)
        try {
          if (verb === 'status') {
            const driveLine = `故事总控：${isDriving(sessionKeyOf(agent)) ? '开（本会话已接管）' : '关（/cue on 开启）'}${binding ? ` · 《${binding.book}》` : ''}`;
            if (!cwd) return { kind: 'success', text: `${driveLine}\n当前没有工作区，也没有活动 run。` };
            let run;
            try {
              run = await getRunStatus(cwd, { runId, bookId: binding?.bookId ?? null, agentId: agent.id });
            } catch {
              return { kind: 'success', text: `${driveLine}\n当前没有活动 run；/cue on 之后用 cue_run 开始一章。` };
            }
            const sheet = statusView(run, 'sheet');
            return {
              kind: 'success',
              text: [
                driveLine,
                `run ${sheet.runId} · ${sheet.state} · 当前 ${sheet.currentStep}`,
                sheet.pendingAuthor ? `等待作者：${sheet.pendingAuthor.reason}` : null,
                `步骤：${sheet.steps.map((step) => `${step.id}=${step.state}`).join(' / ')}`,
              ].filter(Boolean).join('\n'),
            }
          }
          if (!cwd) return { kind: 'error', text: '拿不到当前工作区，无法查看故事总控。' }
          if (verb === 'abort') {
            const run = await getRunStatus(cwd, { runId, bookId: binding?.bookId ?? null, agentId: agent.id })
            const { abortRun } = await import('./lib/run-machine.js')
            await abortRun(cwd, { runId: run.runId, bookId: binding?.bookId ?? null, agentId: agent.id, reason: 'author abort' })
            return { kind: 'success', text: `已中止 run ${run.runId}。` }
          }
          return { kind: 'error', text: '用法：/cue on | /cue off | /cue status | /cue abort [runId]' }
        } catch (error) {
          return { kind: 'error', text: String(error?.message ?? error) }
        }
      },
    }))
  }

  if (ctx.get('agents')?.list) {
    for (const agent of ctx.get('agents').list()) {
      await restoreRun(agent).catch(() => null)
      installAgentGates(agent)
      await restrictMultiBook(agent).catch(() => null)
    }
  }
}
