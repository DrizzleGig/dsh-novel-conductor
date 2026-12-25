import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { createHost, workspace, fakeBeat, writeFile } from './helpers.mjs'
import { activeRunOf, clearRun } from '../lib/session.js'
import { readPanel } from '../lib/panel.js'
import { addBook, initBook } from '../lib/scope.js'

async function fixture(id, services) {
  const cwd = await workspace()
  const host = await createHost({ cwd, services })
  const agent = { id }
  const panel = () => host.ctx.get('novelConductor').panel(agent)
  const command = rawInput => host.commands[0].handler({ agent, rawInput })
  const call = (name, args) => host.registered.find(x => x.definition.name === name).definition.execute(args, { agent })
  return { agent, cwd, call, command, panel }
}

test('空工作区查看不建书，命令保留书名中的空格，其他会话看不到本章', async () => {
  const { panel, command, call, cwd, agent } = await fixture('panel-A')
  assert.deepEqual(await panel(), { scope: 'none', book: null, run: null })
  assert.deepEqual(await readdir(cwd), [])
  assert.equal((await command('/cue scope init 北岸  残卷')).kind, 'success')
  assert.equal((await panel()).book, '北岸  残卷')
  const start = await call('cue_run', { action: 'start', chapter: 9 })
  assert.ok(start.ok)
  assert.equal((await readPanel({ id: 'panel-B' }, cwd)).run, null)
  clearRun(agent.id)
  const { run } = await panel()
  assert.equal(activeRunOf(agent.id), null, '只读面板不接管收据流')
  assert.equal(run.chapter, 9)
  assert.deepEqual(run.steps.map(step => step.id), ['preflight', 'write', 'close'])
  const other = await workspace()
  await initBook(other, { book: '另一本' })
  assert.equal((await readPanel(agent, other, { workspace: cwd })).scope, 'changed')
  await addBook(cwd, { book: '新书' })
  assert.deepEqual(await readPanel(agent, cwd), { scope: 'multi', book: null, run: null })
  assert.equal((await panel()).scope, 'multi')
})

test('仅返回本章的拍板摘要，不携带正文、选项、目录、原始失败详情或产物', async () => {
  const status = { pending: [{ title: '是否赴约？', id: 'secret' }], openDecisions: 1 }
  const { panel, command, call, cwd } = await fixture('panel-pending', { novelBeat: fakeBeat({ status }) })
  await command('/cue scope init 星河')
  const { run: { runId } } = await call('cue_run', { action: 'start', chapter: 2 })
  const waiting = await panel()
  assert.equal(waiting.run.waiting, 'beat-pending')
  assert.equal(waiting.run.decision, '是否赴约？')
  assert.equal(waiting.run.count, 1)
  assert.equal(JSON.stringify(waiting).includes('secret'), false)
  status.pending = []
  status.openDecisions = 0
  await call('cue_run', { action: 'resume', runId })
  await writeFile(cwd, 'secret.md', '秘密原稿')
  await call('cue_step', { runId, stepId: 'write', artifact: { path: 'secret.md' } })
  await call('cue_step', { runId, stepId: 'segment' })
  const view = await panel()
  assert.equal(view.run.steps.find(s => s.id === 'segment').verified, false)
  assert.equal(view.run.chars, 4)
  assert.doesNotMatch(JSON.stringify(view), /secret|秘密原稿|receipt|sha256|agentId|runId|cwd/)
  await call('cue_step', { runId, stepId: 'verify', status: 'failed', note: 'secret' })
  assert.equal((await panel()).run.error, 'author-or-model-failed')
  assert.doesNotMatch(JSON.stringify(await panel()), /secret/)
})

test('开章被阻止、终止和完成后仍可回看最后结果', async () => {
  const { panel, command, call, cwd } = await fixture('panel-final')
  await command('/cue scope init 观潮')
  const start = chapter => call('cue_run', { action: 'start', chapter })
  await call('cue_run', { action: 'start', chapter: 1, required_capabilities: ['fade'] })
  assert.deepEqual((await panel()).run.missing, ['fade'])
  const first = await start(2)
  await call('cue_run', { action: 'abort', runId: first.run.runId })
  assert.equal((await panel()).run.state, 'aborted')
  const { run: { runId } } = await start(3)
  await writeFile(cwd, 'test.md', '日暮。')
  await call('cue_step', { runId, stepId: 'write', artifact: { path: 'test.md' } })
  await call('cue_step', { runId, stepId: 'close' })
  assert.equal((await panel()).run.state, 'completed')
  assert.equal((await panel()).run.chapter, 3)
})

test('历史摘要缓存不遮住新章、其他会话和已变更的工作区', async () => {
  const { agent, cwd, panel, command, call } = await fixture('panel-history')
  await command('/cue scope init 第一本')
  const other = { id: 'panel-other' }
  const start = chapter => call('cue_run', { action: 'start', chapter })
  const abort = runId => call('cue_run', { action: 'abort', runId })
  await abort((await start(1)).run.runId)
  assert.equal((await panel()).run.chapter, 1)
  assert.equal((await panel()).run.state, 'aborted')
  assert.equal((await readPanel(other, cwd)).run, null)
  assert.equal((await readPanel(other, cwd)).run, null)
  // Start and finish between two refreshes, with no active pointer left.
  await abort((await start(2)).run.runId)
  assert.equal((await panel()).run.chapter, 2)
  await start(3)
  assert.equal((await panel()).run.chapter, 3)
  assert.equal((await readPanel(other, cwd)).run, null)
  const otherDir = await workspace()
  await initBook(otherDir, { book: '第二本' })
  assert.deepEqual(await readPanel(agent, otherDir), { scope: 'single', book: '第二本', run: null })
})
