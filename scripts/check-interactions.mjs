// Local UI acceptance. Supply React 18, react-dom 18 and playwright-core
// via NODE_PATH. Only the DSH slot / transport and sibling services are fakes.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createHost, fakeBeat, fakeFade, fakeVoice, workspace, writeFile } from '../test/helpers.mjs'
import { DESCRIPTORS } from '../lib/remote-contract.js'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright-core')
const out = process.argv[2]
if (out) await mkdir(out, { recursive: true })
const cwd = await workspace('conductor-ui-')
const status = { pending: [{ title: '林舟要把父亲留下的信交给渡船上的陌生人吗？' }], openDecisions: 1 }
const host = await createHost({ cwd, services: {
  novelBeat: fakeBeat({ status }), novelFade: fakeFade(), novelVoice: fakeVoice(),
} })
const service = host.ctx.get('novelConductor')
const agent = { id: 'edge-A' }
const command = (rawInput, who = agent) => host.commands[0].handler({ agent: who, rawInput })
const call = (name, args) => host.registered.find(x => x.definition.name === name).definition.execute(args, { agent })
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const page = await browser.newPage({ viewport: { width: 360, height: 810 } })
const errors = []
page.on('pageerror', error => errors.push(error.message))
page.setDefaultTimeout(15000)
const by = (role, name) => page.getByRole(role, { name, exact: true })
const button = name => by('button', name)
const label = text => page.getByText(text, { exact: true })
const checked = value => page.locator('.cue-header [role=switch][aria-checked="' + value + '"]').waitFor()
const shot = async name => {
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.cue-body, .cue-header, body')].some(x => x.scrollWidth > x.clientWidth + 1)), false)
  if (out) await page.screenshot({ path: join(out, name + '.png') })
}
const history = []
try {
  await page.exposeFunction('invoke', async (method, sid, on) => {
    const descriptor = DESCRIPTORS.find(item => item.method === method)
    const who = { id: sid }
    descriptor.parameters.forEach((item, i) => item.codec.create().parse([sid, on][i]))
    if (method === 'setMode') {
      history.push([sid, on])
      assert.equal((await command(on ? '/cue on' : '/cue off', who)).kind, 'success')
    }
    const value = method === 'panel' ? await service.panel(who) : { on: service.isDriving(sid) }
    return { ok: true, value: descriptor.result.create().parse(value) }
  })
  await page.setContent('<style>body{margin:0;font:14px "Microsoft YaHei",sans-serif;color:#222d31}#header{display:flex;justify-content:flex-end;padding:9px 10px;border-bottom:1px solid #8883}#pane{height:calc(100vh - 50px)}.dark{background:#20252c;color:#edf2f6}</style><div id="header"></div><div id="pane"></div>')
  for (const name of ['react', 'react-dom']) {
    await page.addScriptTag({ path: join(dirname(require.resolve(name)), 'umd', name + '.production.min.js') })
  }
  await page.evaluate(() => {
    window.__ModuleLoader__ = { load: spec => { window.plugin = spec.factory(() => React) } }
  })
  await page.addScriptTag({ path: fileURLToPath(new URL('../client.js', import.meta.url)) })
  await page.evaluate(async () => {
    const roots = ['header', 'pane'].map(id => ReactDOM.createRoot(document.getElementById(id)))
    const slots = {}
    const remote = {}
    const tabs = new Map([['novel-beat', {}]])
    let sid = 'edge-A'
    let opened = false
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => {
      if (window.deny) throw new Error('denied')
      window.copied = text
    } } })
    const ctx = {
      effect: fn => fn(), inject: (_, fn) => fn(ctx),
      slots: { inject: (_, fn) => fn(), register: (meta, view) => { slots[meta.name] = { meta, view } } },
      remote: { async $mount(contract) {
        for (const { method } of contract.descriptors) remote[method] = async (...args) => {
          window.calls.push([method, ...args])
          if (method === window.fail) throw new Error('模拟断连')
          if (method === window.delay) await new Promise(resolve => { window.release = resolve })
          return window.invoke(method, ...args)
        }
      } },
      get: key => ({
        'remote.cueMode': remote,
        sidebarRightTabs: { register: tab => tabs.set(tab.kind, tab), get: kind => tabs.get(kind) },
        sidebarRight: { openTab(kind) {
          if (window.openFail) throw new Error('open failed')
          window.lastTab = kind
          if (!tabs.has(kind)) throw new Error('missing tab')
          opened = kind === 'novel-conductor'
          render(sid)
        } },
      })[key],
    }
    window.calls = []
    window.render = next => {
      sid = next
      for (const [index, name] of ['conversation.session.header.utilities', 'sidebar.right.pane.tab'].entries()) {
        const { meta, view } = slots[name]
        roots[index].render(index && !opened ? null : React.createElement(view, meta.inject({ sessionId: sid })))
      }
    }
    await window.plugin.apply(ctx)
    render(sid)
  })
  await checked(false)
  await page.evaluate(() => { window.openFail = true })
  await button('打开故事总控侧栏').click()
  await page.evaluate(() => { window.openFail = false })
  await button('重试打开故事总控侧栏').click()
  await label('尚未绑定').waitFor()
  assert.deepEqual(history, [])
  await page.getByLabel('作品名称').fill('雾港 来信')
  await button('复制建书命令').click()
  const init = await page.evaluate(() => window.copied)
  assert.equal(init, '/cue scope init 雾港 来信')
  await command(init)
  await button('刷新进度').click()
  await label('雾港 来信').waitFor()
  await page.evaluate(() => { window.delay = 'setMode' })
  await page.locator('.cue-header [role=switch]').dblclick()
  await page.waitForFunction(() => !!window.release)
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'))
    document.querySelector('.cue-pane .cue-switch').click()
    window.delay = null
    window.release()
  })
  await checked(true)
  assert.deepEqual(history, [['edge-A', true]])
  await page.getByLabel('章节序号').fill('13')
  await button('复制开章提示').click()
  assert.match(await page.evaluate(() => window.copied), /第13章/)
  assert.equal((await service.panel(agent)).run, null)
  await shot('start')
  const start = await call('cue_run', { action: 'start', chapter: 13, required_capabilities: ['beat', 'voice', 'fade'] })
  assert.equal(start.run.state, 'awaiting_author')
  const runId = start.run.runId
  await button('刷新进度').click()
  await label('等你拍板').waitFor()
  await shot('waiting')
  await button('去拍板台').click()
  assert.equal(await page.evaluate(() => window.lastTab), 'novel-beat')
  status.pending = []
  status.openDecisions = 0
  await call('cue_run', { action: 'resume', runId })
  await button('打开故事总控侧栏').click()
  await label('下一步 · 写正文').waitFor()
  await label('登记段落').click()
  await page.getByText('把最后一段交给拍板台', { exact: false }).waitFor()
  await page.keyboard.press('Enter')
  await page.evaluate(() => { window.deny = true })
  await button('复制继续提示').click()
  await page.getByLabel('手动复制').waitFor()
  await writeFile(cwd, 'draft.md', '船灯倒映在江面。')
  await call('cue_step', { runId, stepId: 'write', artifact: { path: 'draft.md' } })
  await call('cue_step', { runId, stepId: 'segment' })
  await button('刷新进度').click()
  await label('待核实').waitFor()
  await label('登记段落待核实').waitFor()
  await button('复制核实提示').click()
  assert.match(await page.getByLabel('手动复制').inputValue(), /不要直接改稿或重复登记/)
  await button('刷新进度').click()
  await page.evaluate(() => { window.deny = false })
  await button('复制核实提示').click()
  assert.match(await page.evaluate(() => window.copied), /缺哪些凭据/)
  await page.setViewportSize({ width: 256, height: 620 })
  await page.evaluate(() => document.body.classList.add('dark'))
  await shot('narrow-dark')
  await page.evaluate(() => { window.fail = 'setMode' })
  await page.locator('.cue-pane [role=switch]').click()
  await page.getByRole('alert').waitFor()
  await page.evaluate(() => { window.fail = null })
  await button('重新读取故事总控状态').first().click()
  await checked(true)
  assert.equal(history.length, 1, 'retry reads before writing')
  await page.evaluate(() => { window.fail = 'panel' })
  await button('刷新进度').click()
  await page.getByText('暂时无法读取章节', { exact: false }).waitFor()
  await page.evaluate(() => { window.fail = null })
  await button('刷新进度').click()
  await label('待核实').waitFor()
  await page.evaluate(() => {
    window.delay = 'status'
    window.release = null
    window.render('edge-B')
  })
  await page.waitForFunction(() => !!window.release)
  assert.equal(await page.locator('.cue-header .cue-switch').isDisabled(), true)
  assert.equal(await label('待核实').count(), 0)
  await page.evaluate(() => { window.delay = null; window.release() })
  await checked(false)
  await page.evaluate(() => window.render('edge-A'))
  await checked(true)
  const readCount = await page.evaluate(() => {
    const previous = window.calls.length
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    return previous
  })
  assert.equal(await page.evaluate(() => window.calls.length), readCount)
  await page.evaluate(() => {
    delete document.visibilityState
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.waitForFunction(previous => window.calls.length > previous, readCount)
  await page.locator('.cue-pane [role=switch]').click()
  await checked(false)
  assert.deepEqual(history, [['edge-A', true], ['edge-A', false]])
  assert.deepEqual(errors, [])
  console.log('PASS Edge: open/retry, init, switch, clipboard, Beat, resume, receipts, keyboard, narrow/dark, network, sessions')
} finally {
  await browser.close()
}
