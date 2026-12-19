// Synthetic DSH events, isolated workspaces, no real profiles.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { beatSegment, verifiedStatus, createHost, exec, fakeBeat, fakeFade, fakeVoice, result, workspace, writeFile } from './helpers.mjs'
import { listRuns, readReceipts, readRun, writeRun } from '../lib/run-store.js'
import { clearRun } from '../lib/session.js'
import { pendingRaw, enqueueRaw } from '../lib/receipt-bus.js'

const book = '回归测试'
const text = '雪落在肩上，门后传来一声轻响。'
const hash = 'sha256:' + createHash('sha256').update(text).digest('hex')
const receipt = { kind: 'digest', artifactId: 'digest:ch1:v1', chapter: 1, revision: 20, hash }
const chapter = 1

async function fixture(services = {}, options = {}) {
  const cwd = await workspace()
  const guards = []
  const hooks = new Map()
  const agent = {
    id: randomUUID(),
    ctx: {
      get: name => name === 'tools' ? { guard: fn => guards.push(fn) } : null,
      on: (name, fn) => hooks.set(name, fn),
    },
  }
  const host = await createHost({ cwd, agents: [agent], services })
  const call = (name, args) => host.registered.find(x => x.definition.name === name)
    .definition.execute(args, { agent, toolCallId: randomUUID() })
  const cmd = rawInput => host.commands[0].handler({ agent, rawInput })
  await cmd('on')
  const init = () => call('cue_scope', { action: 'init', book })
  const start = (extra = {}) => call('cue_run', { action: 'start', book, chapter, ...extra })
  if (options.unbound) return { start, init, cwd }
  const { binding: { bookId } } = await init()
  if (options.noRun) return { start, bookId, cwd, host, agent, cmd }
  const first = await start(options)
  assert.equal(first.ok, true)
  assert.equal(first.blocked, false)
  const runId = first.run.runId
  const step = (stepId, extra = {}) => call('cue_step', { runId, stepId, ...extra })
  const write = async (body = text, key = 'write-1') => {
    await writeFile(cwd, 'draft.md', body)
    return step('write', { artifact: { path: 'draft.md', chars: [...body].length }, idempotencyKey: key })
  }
  const action = action => call('cue_run', { action, runId })
  const read = () => readRun(cwd, runId, bookId)
  const send = (name, value, args = {}) => host.emit(
    exec(name, agent.id, { book, chapter, dir: cwd, ...args }, randomUUID()), result(value))
  return { host, agent, start, first, runId, cwd, bookId, step, write, action, read, send, guards, hooks, cmd }
}

test('未初始化工作区不创建无书身份的 run，初始化后可启动', async () => {
  const f = await fixture({}, { unbound: true })
  assert.equal((await f.start()).code, 'no-binding')
  assert.equal((await listRuns(f.cwd)).length, 0)
  const { binding } = await f.init()
  assert.equal((await f.start()).run.bookId, binding.bookId)
})

test('同会话并发启动仅保留一个活动 run', async () => {
  const f = await fixture({}, { noRun: true })
  const starts = await Promise.all([1, 2, 3].map(chapter => f.start({ chapter })))
  assert.equal(starts.filter(x => x.ok).length, 1)
  assert.equal(starts.filter(x => x.code === 'run-active').length, 2)
  assert.equal((await listRuns(f.cwd, f.bookId)).length, 1)
})

test('Beat 回查途中中止，迟到结果不能恢复流程', { timeout: 15000 }, async () => {
  const beat = fakeBeat()
  const f = await fixture({ novelBeat: beat })
  await f.write()
  await f.send('beat_segment', { ok: true, segmentId: 's1' })
  let enter, release
  const entered = new Promise(resolve => { enter = resolve })
  const waiting = new Promise(resolve => { release = resolve })
  beat.getArtifact = async () => {
    enter()
    await waiting
    return { found: true, kind: 'segment', revision: 11 }
  }
  const pending = f.step('segment')
  await entered
  try {
    assert.equal((await f.action('abort')).run.state, 'aborted')
    assert.equal((await f.read()).state, 'aborted')
  } finally {
    release()
  }
  assert.equal((await pending).code, 'run-changed')
  assert.equal((await f.read()).state, 'aborted')
})

test('重复等待、Beat 断开、缺少决策状态都不能代替作者确认', async () => {
  const status = { book, chapter, pending: [], openDecisions: 0, stateDetail: { pendingCustom: 1 } }
  const beat = fakeBeat({ status })
  const f = await fixture({ novelBeat: beat })
  assert.equal(f.first.run.state, 'awaiting_author')
  assert.equal((await f.step('write', { status: 'needs_author' })).code, 'awaiting-author')
  assert.equal((await f.action('resume')).waiting, true)
  for (const response of [null, {}, { lastSegment: null }]) {
    beat.getStatus = async () => response
    assert.equal((await f.action('resume')).code, 'beat-unavailable')
    assert.equal((await f.read()).pendingAuthor.reason, 'beat-pending')
    assert.equal((await f.write()).code, 'awaiting-author')
  }
  beat.getStatus = async () => ({ ...status, stateDetail: { pendingCustom: 0 } })
  assert.equal((await f.action('resume')).run.state, 'writing')
  assert.equal((await f.write()).run.currentStep, 'segment')
})

test('正文回退后可复用幂等键，当前产物只留新稿，solo 计划无额外阶段', async () => {
  const f = await fixture()
  assert.deepEqual(f.first.run.runbook.phases.map(x => x.id), ['preflight', 'write', 'close'])
  await f.write()
  await writeFile(f.cwd, 'draft.md', text + '风停了。')
  const retry = await f.step('close', { idempotencyKey: 'end' })
  assert.equal(retry.code, 'artifact-stale')
  const next = await f.write(text + '风停了。')
  assert.equal(next.ok, true)
  assert.equal(next.run.committedArtifacts.length, 1)
  assert.equal((await f.step('close', { idempotencyKey: 'end' })).run.state, 'completed')
})

test('段落回退后必须重新验证，第二次收尾只核对替换段落', async () => {
  const status = { book, chapter, pending: [], openDecisions: 0, lastSegment: null }
  const artifacts = {}
  const f = await fixture({ novelBeat: fakeBeat({ status, artifacts }) })
  await f.write()
  for (const id of ['s1', 's2']) {
    const segment = beatSegment(id, text, 'draft.md')
    artifacts[id] = { found: true, kind: 'segment', hash: segment.hash, segment }
    status.lastSegment = { id }
    await f.send('beat_segment', { ok: true, segment })
    assert.equal((await f.step('segment', { idempotencyKey: 'seg' })).ok, true)
    if (id === 's2') assert.equal((await f.step('verify')).code, 'missing-receipt')
    Object.assign(status, verifiedStatus(text))
    await f.send('beat_verify', { ok: true, verified: true }, { text })
    assert.equal((await f.step('verify')).ok, true)
    if (id === 's1') {
      status.lastSegment = null
      assert.equal((await f.step('close')).code, 'beat-reverted')
    }
  }
  const close = await f.step('close')
  assert.equal(close.run.state, 'completed')
  assert.deepEqual(close.run.committedArtifacts.filter(x => x.kind === 'beat').map(x => x.artifactId), ['s2'])
})

test('Voice 必须检查同一份正文，丢弃未绑定内容，正确重试后完成且磁盘无正文', async () => {
  const f = await fixture({ novelVoice: fakeVoice() }, { required_capabilities: ['voice'] })
  await f.write()
  for (const args of [{}, { workId: 'old' }, { text: text.replace('雪', '雨') }, { text: text + '别章' }]) {
    await f.send('voice_check', { status: 'completed', pass: true }, args)
    assert.equal((await f.step('verify')).code, 'voice-input-mismatch')
  }
  await f.send('voice_check', { status: 'completed', pass: true }, { text })
  assert.equal((await f.step('verify')).ok, true)
  assert.equal((await f.step('close')).run.state, 'completed')
  const receipts = await readReceipts(f.cwd, f.runId, f.bookId)
  assert.equal(JSON.stringify([receipts, await f.read()]).includes(text), false)
})

test('Voice 按路径检查需要执行前后正文都相同', async () => {
  const f = await fixture({ novelVoice: fakeVoice() }, { required_capabilities: ['voice'] })
  await f.write()
  async function lint(change) {
    const call = exec('voice_check', f.agent.id, { book, chapter, dir: f.cwd, path: join(f.cwd, 'draft.md') }, randomUUID())
    call.token = Symbol()
    const outcome = await f.hooks.get('tools/execute')({ ...call }, async () => {
      if (change) await writeFile(f.cwd, 'draft.md', '不同正文')
      return result({ status: 'completed', pass: true })
    })
    if (change) await writeFile(f.cwd, 'draft.md', text)
    await f.host.emit(call, outcome)
    return f.step('verify')
  }
  assert.equal((await lint(true)).code, 'voice-input-mismatch')
  assert.equal((await lint(false)).ok, true)
  assert.equal((await f.step('close')).ok, true)
})

test('Fade 收据必须与本章、回查产物匹配，关闭前再次检查完整性', async () => {
  const artifact = { ...receipt, id: receipt.artifactId, exists: true, integrity: 'verified' }
  const fade = fakeFade({ revision: 21, artifacts: { [receipt.artifactId]: { found: true, artifact } } })
  const f = await fixture({ novelFade: fade }, { required_capabilities: ['fade'] })
  await f.write()
  await f.send('memo_digest', { ok: true, receipt: { ...receipt, revision: undefined } })
  assert.equal((await f.step('digest', { artifact: receipt })).code, 'digest-no-revision')
  await f.send('memo_digest', { ok: true, receipt })
  for (const override of [{ revision: 19 }, { artifactId: 'old' }, { hash: 'wrong' }]) {
    assert.equal((await f.step('digest', { artifact: override })).code, 'digest-conflict')
  }
  for (const [key, value, code] of [
    ['hash', 'wrong', 'digest-conflict'], ['chapter', 2, 'digest-conflict'],
    ['revision', 19, 'digest-conflict'], ['integrity', 'stale', 'digest-stale'],
    ['integrity', 'unavailable', 'digest-unverified'], ['exists', false, 'digest-stale'],
  ]) {
    const old = artifact[key]
    artifact[key] = value
    assert.equal((await f.step('digest')).code, code)
    artifact[key] = old
  }
  assert.equal((await f.step('digest')).ok, true)
  artifact.integrity = 'stale'
  assert.equal((await f.step('close')).code, 'digest-stale')
  artifact.integrity = 'verified'
  assert.equal((await f.step('digest')).code, 'missing-receipt')
  await f.send('memo_digest', { ok: true, receipt })
  assert.equal((await f.step('digest')).ok, true)
  assert.equal((await f.step('close')).run.state, 'completed')
})

test('同人项目在直调、关闭再开启后仍与活动 run 一致', async () => {
  const novelFanfic = {
    getStatus: async () => ({ status: 'ok', data: { project: 'A', imported: true, chapters: 1 } }),
    getContract: async () => ({ status: 'ok', data: { markdown: '契约' } }),
  }
  const f = await fixture({ novelFanfic }, { required_capabilities: ['fanfic'] })
  const check = project => f.guards[0](exec('fic_check', f.agent.id, { project, chapter: 'ch001', root: f.cwd }))
  assert.equal(check('B').info.code, 'cross-project')
  await f.cmd('off')
  clearRun(f.agent.id)
  await f.cmd('on')
  assert.equal(check('A'), undefined)
  assert.equal(check('B').info.code, 'cross-project')
})

test('无流程不缓存事件，活动队列有上限，关闭后清空', async () => {
  const f = await fixture({ novelVoice: fakeVoice() }, { noRun: true })
  const send = () => enqueueRaw(exec('voice_check', f.agent.id, { book, chapter, text }, randomUUID()), result({ pass: true }))
  send()
  assert.equal(pendingRaw(f.agent.id), 0)
  const runId = (await f.start({ required_capabilities: ['voice'] })).run.runId
  await writeFile(f.cwd, 'draft.md', text)
  const step = f.host.registered.find(x => x.definition.name === 'cue_step').definition
  await step.execute({ runId, stepId: 'write', artifact: { path: 'draft.md' } }, { agent: f.agent })
  for (let i = 0; i < 200; i++) send()
  assert.equal(pendingRaw(f.agent.id), 128)
  await f.cmd('off')
  assert.equal(pendingRaw(f.agent.id), 0)
})

test('磁盘旧快照不能覆盖新版本', async () => {
  const f = await fixture()
  const stale = await f.read()
  await f.write()
  await assert.rejects(() => writeRun(f.cwd, stale), { code: 'run-changed' })
  assert.equal((await f.read()).currentStep, 'close')
})

test('预检后出现待拍板项，write 必须等待作者', async () => {
  const status = { book, chapter, pending: [], openDecisions: 0 }
  const f = await fixture({ novelBeat: fakeBeat({ status }) })
  status.openDecisions = 1
  assert.equal((await f.write()).run.state, 'awaiting_author')
  status.openDecisions = 0
  assert.equal((await f.action('resume')).waiting, false)
  assert.equal((await f.write()).ok, true)
})

test('沉淀前修改正文直接退回 write，避免在 digest 无法重交', async () => {
  const f = await fixture({ novelFade: fakeFade() }, { required_capabilities: ['fade'] })
  await f.write()
  await writeFile(f.cwd, 'draft.md', text + '新稿')
  const retried = await f.step('digest')
  assert.equal(retried.code, 'artifact-stale')
  assert.equal(retried.run.currentStep, 'write')
  assert.equal((await f.write(text + '新稿')).run.currentStep, 'digest')
})

async function beatFlow(body = text) {
  const status = { book, chapter, pending: [], openDecisions: 0, lastSegment: { id: 's1' }, ...verifiedStatus(body) }
  const artifacts = {}
  const f = await fixture({ novelBeat: fakeBeat({ status, artifacts }) })
  await f.write(body)
  const register = async segment => {
    artifacts[segment.id] = { found: true, kind: 'segment', hash: segment.hash, segment }
    await f.send('beat_segment', { ok: true, segment })
    return f.step('segment')
  }
  const check = async input => f.send('beat_verify', { ok: true, verified: true }, { text: input })
  return { ...f, status, artifacts, register, check }
}

test('Beat 段落必须命中本章同一文件、范围、内容和提交状态', async () => {
  const f = await beatFlow()
  const segment = beatSegment('s1', text, 'draft.md')
  for (const changes of [{ file: 'other.md' }, { chapter: 2 }, { status: 'reverted' },
    { offsetStart: -1 }, { offsetEnd: text.length + 1 }, { offsetStart: 1 },
    { hash: beatSegment('s1', '别的').hash }]) {
    const expected = changes.status === 'reverted' ? 'artifact-reverted' : 'segment-input-mismatch'
    assert.equal((await f.register({ ...segment, ...changes })).code, expected)
  }
  assert.equal((await f.register(segment)).ok, true)
  assert.equal((await f.read()).steps.find(x => x.id === 'segment').note, null)
})

test('Beat 按 LF 与 UTF-16 核对多段，收尾回查扫描中的早期段落', async () => {
  const first = '❄️雪🦉\n'
  const body = first.replace('\n', '\r\n') + text
  const f = await beatFlow(body)
  const s0 = beatSegment('s0', first, 'draft.md')
  f.artifacts.s0 = { found: true, kind: 'segment', hash: s0.hash, segment: s0 }
  f.status.chapterMeta.decisionScan = { status: 'no-candidate', segmentIds: ['s0', 's1'] }
  assert.equal((await f.register({ ...beatSegment('s1', text, 'draft.md'),
    offsetStart: first.length, offsetEnd: first.length + text.length })).ok, true)
  await f.check(body)
  assert.equal((await f.step('verify')).ok, true)
  s0.file = 'other.md'
  assert.equal((await f.step('close')).code, 'segment-input-mismatch')
  assert.equal((await f.read()).currentStep, 'segment')
})

test('Beat 验章拒收其他正文、过期摘要及被后续失败取代的成功收据', async () => {
  const f = await beatFlow()
  await f.register(beatSegment('s1', text, 'draft.md'))
  await f.check('别的内容')
  assert.equal((await f.step('verify')).code, 'beat-input-mismatch')
  await f.check(text)
  await f.host.emit(exec('beat_verify', f.agent.id, { book, chapter, dir: f.cwd, text }, randomUUID()), result({}, true))
  assert.equal((await f.step('verify')).code, 'missing-receipt')
  Object.assign(f.status, verifiedStatus('另一本书'))
  await f.check(text)
  assert.equal((await f.step('verify')).code, 'beat-unverified')
  Object.assign(f.status, verifiedStatus(text))
  await f.check(text)
  assert.equal((await f.step('verify')).ok, true)
  const receipts = await readReceipts(f.cwd, f.runId, f.bookId)
  assert.ok(receipts.every(r => r.bookId === f.bookId))
  assert.equal(receipts.at(-1).inputHash, hash)
  assert.equal(JSON.stringify(receipts).includes(text), false)
  assert.equal((await f.step('close')).ok, true)
})

test('Beat 验证后新增岔路即使 openDecisions 为零也须重新验章', async () => {
  const f = await beatFlow()
  await f.register(beatSegment('s1', text, 'draft.md'))
  await f.check(text)
  assert.equal((await f.step('verify')).ok, true)
  f.status.chapterState = 'writing'
  Object.assign(f.status.chapterMeta, { status: 'pending', verifiedAt: null })
  assert.equal((await f.step('close')).code, 'beat-unverified')
  assert.equal((await f.read()).currentStep, 'verify')
  Object.assign(f.status, verifiedStatus(text))
  assert.equal((await f.step('verify')).code, 'missing-receipt')
  await f.check(text)
  assert.equal((await f.step('verify')).ok, true)
  assert.equal((await f.step('close')).run.state, 'completed')
})

test('同人检查短文通过不能替代本章，按文件检查时需前后内容相同', async () => {
  const novelFanfic = {
    getStatus: async () => ({ status: 'ok', data: { project: 'A', imported: true, chapters: 1 } }),
    getContract: async () => ({ status: 'ok', data: { markdown: '契约' } }),
  }
  const f = await fixture({ novelFanfic }, { required_capabilities: ['fanfic'] })
  await f.write()
  const args = { project: 'A', chapter: 'ch001', root: f.cwd }
  const value = { ok: true, pass: true, status: 'completed', source: 'canon', revision: 1 }
  await f.send('fic_check', { ...value, pass: false }, { ...args, text })
  await f.send('fic_check', value, { ...args, text: '雪。' })
  assert.equal((await f.step('verify')).code, 'fanfic-input-mismatch')
  for (const change of [true, false]) {
    const call = exec('fic_check', f.agent.id, { ...args, file: 'draft.md' }, randomUUID())
    call.token = Symbol()
    const outcome = await f.hooks.get('tools/execute')({ ...call }, async () => {
      if (change) await writeFile(f.cwd, 'draft.md', '已改稿')
      return result(value)
    })
    if (change) await writeFile(f.cwd, 'draft.md', text)
    await f.host.emit(call, outcome)
    const verify = await f.step('verify')
    if (change) assert.equal(verify.code, 'fanfic-input-mismatch')
    else assert.equal(verify.ok, true)
  }
  assert.equal((await f.step('close')).run.state, 'completed')
})

test('Beat 执行顺序先写入和登记，扫描后再校验，按能力裁剪', async () => {
  const { buildRunbook } = await import('../lib/runbook.js')
  const ready = { installed: true, ready: true }
  const phases = buildRunbook({ beat: ready, voice: ready }).phases
  assert.deepEqual(phases.map(p => p.id), ['preflight', 'context', 'write', 'segment', 'plan', 'await_author', 'verify', 'close'])
  assert.deepEqual(phases.find(p => p.id === 'verify').calls, ['beat_verify', 'voice_check'])
  assert.equal(buildRunbook({ voice: ready }).phases.some(p => p.id === 'plan'), false)
})

test('Fade 数字和数组卡片数正确转录，异常值保持未知', async () => {
  const { projectValue } = await import('../lib/receipt.js')
  const count = cards => projectValue('memo_digest', { cards }).cards
  assert.deepEqual([0, 1, [], [{}, {}], -1, 0.5, null].map(count), [0, 1, 0, 2, null, null, null])
})
