// The header and right pane share one controller per mounted DSH session.

window.__ModuleLoader__.load({
  id: 'dsh-novel-conductor',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function scalar(validate) {
      return {
        parse(value) {
          validate(value)
          return value
        },
        safeParse(value) {
          try {
            validate(value)
            return { success: true, data: value }
          } catch (error) {
            return { success: false, error }
          }
        },
      }
    }

    const sessionIdSchema = scalar((value) => {
      if (typeof value !== 'string' || value.length === 0) throw new Error('sessionId must be a non-empty string')
    })
    const booleanSchema = scalar((value) => {
      if (typeof value !== 'boolean') throw new Error('on must be a boolean')
    })
    const modeResultSchema = scalar((value) => {
      if (!value || typeof value.on !== 'boolean') throw new Error('result must be { on: boolean }')
    })
    const panelSchema = scalar(value => {
      if (!value || typeof value.scope !== 'string' || (value.run !== null && !Array.isArray(value.run?.steps))) {
        throw new Error('invalid chapter panel')
      }
    })
    const codec = (typeSymbol, schema) => ({ mode: 'strict', typeSymbol, create: () => schema })
    const param = (name, schema) => ({ name, wire: name, source: 'json', codec: codec(name, schema) })

    const TYPERT_REMOTE = {
      package: 'dsh-novel-conductor',
      descriptors: [
        {
          id: 'dsh-novel-conductor#cueMode/status', namespace: 'cueMode', service: 'cueMode', method: 'status',
          invocation: { kind: 'direct' }, parameters: [param('sessionId', sessionIdSchema)],
          result: codec('CueMode', modeResultSchema),
        },
        {
          id: 'dsh-novel-conductor#cueMode/setMode', namespace: 'cueMode', service: 'cueMode', method: 'setMode',
          invocation: { kind: 'direct' }, parameters: [param('sessionId', sessionIdSchema), param('on', booleanSchema)],
          result: codec('CueMode', modeResultSchema),
        },
        {
          id: 'dsh-novel-conductor#cueMode/panel', namespace: 'cueMode', service: 'cueMode', method: 'panel',
          invocation: { kind: 'direct' }, parameters: [param('sessionId', sessionIdSchema)],
          result: codec('CuePanel', panelSchema),
        },
      ],
    }

    const TAB_ID = 'dsh-novel-conductor-panel'
    const KIND = 'novel-conductor'

    function sessionIdOf(value) {
      const id = typeof value === 'string' ? value : value?.sessionId ?? value?.id ?? value?.session?.id
      return typeof id === 'string' && id.trim() ? id : null
    }

    async function request(ctx, action, ...args) {
      const remote = ctx.get('remote.cueMode')
      if (typeof remote?.[action] !== 'function') throw new Error('请重载故事总控插件')
      let timer
      try {
        const result = await Promise.race([
          remote[action](...args),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('连接超时，请重新读取状态')), 12000)
          }),
        ])
        if (result?.ok === false) throw new Error(result.error?.message || '服务暂不可用')
        const value = result?.ok === true ? result.value : result
        return (action === 'panel' ? panelSchema : modeResultSchema).parse(value)
      } finally {
        clearTimeout(timer)
      }
    }

    function createController(ctx, sid, release) {
      let state = { on: null, busy: false, loading: false, panel: null, error: '', panelError: '' }
      const listeners = new Set()
      let panels = 0
      let seq = 0
      let panelSeq = 0
      let timer
      const update = patch => {
        state = { ...state, ...patch }
        for (const notify of listeners) notify()
      }
      async function loadPanel() {
        if (!panels || !sid || state.loading || state.busy) return
        const id = ++panelSeq
        update({ loading: true })
        try {
          const panel = await request(ctx, 'panel', sid)
          if (id === panelSeq) update({ panel, loading: false, panelError: '' })
        } catch {
          if (id === panelSeq) update({ panel: null, loading: false, panelError: '暂时无法读取章节。请确认工作区可用，再刷新。' })
        }
      }
      let reading = false
      async function run(action, silent = false) {
        const write = action !== 'status'
        if (!sid || state.busy || (!write && reading)) return
        if (write && state.on === null) return
        const id = ++seq
        const target = !state.on
        if (write) {
          ++panelSeq
          update({ busy: true, error: '', loading: false })
        } else {
          reading = true
          if (!silent) update({ error: '', on: null })
        }
        try {
          const { on } = await request(ctx, action, sid, ...(write ? [target] : []))
          if (id !== seq) return
          if (write && on !== target) throw new Error('开关状态已变化，请重新读取')
          update({ on, busy: false, error: '' })
          if (write) loadPanel()
        } catch (error) {
          if (id !== seq) return
          update({ on: null, busy: false, error: String(error?.message || '读取失败').slice(0, 120) })
        } finally {
          if (!write) reading = false
        }
      }
      function refresh() {
        if (document.visibilityState === 'hidden' || state.busy) return
        run('status', true)
        loadPanel()
      }
      function visibility() {
        clearInterval(timer)
        if (document.visibilityState !== 'hidden') {
          refresh()
          timer = setInterval(refresh, 10000)
        }
      }
      function subscribe(notify, panel) {
        listeners.add(notify)
        if (panel) ++panels
        if (listeners.size === 1) {
          document.addEventListener('visibilitychange', visibility)
          visibility()
        } else if (panel) refresh()
        return () => {
          listeners.delete(notify)
          if (panel && --panels === 0) {
            ++panelSeq
            state = { ...state, panel: null, panelError: '', loading: false }
          }
          if (!listeners.size) {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', visibility)
            // React may immediately re-subscribe the same view in Strict Mode.
            queueMicrotask(() => { if (!listeners.size) release() })
          }
        }
      }
      return {
        snapshot: () => state,
        header: fn => subscribe(fn, false),
        pane: fn => subscribe(fn, true),
        refresh,
        toggle: () => run(state.on === null ? 'status' : 'setMode'),
      }
    }

    const icons = {
      book: 'M12 6C9 4 6 4 2 4v15c4 0 7 0 10 2 3-2 6-2 10-2V4c-4 0-7 0-10 2Zm0 0v15',
      check: 'm5 12 4 4L19 6',
      copy: 'M9 9h12v12H9zM15 6V3H3v12h3',
      refresh: 'M20 11a8 8 0 1 0-2 7M20 4v7h-7',
      arrow: 'M4 12h16m-6-6 6 6-6 6',
      chevron: 'm7 10 5 5 5-5',
      alert: 'M12 6v7m0 4v.1M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0',
    }
    function icon(name, size = 16) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: icons[name] }))
    }

    function ModeSwitch({ control, state, compact }) {
      const { on, busy, error } = state
      const label = error ? '重新读取故事总控状态' : '本会话故事总控'
      const title = error ? error + ' · 点击重试' : busy ? '正在切换' : on === null ? '正在读取状态'
        : (on ? '关闭' : '开启') + '本会话的故事总控，影响拍板、记忆、文风和同人检查'
      return h('button', {
        className: 'cue-switch', type: 'button', title, 'aria-label': label,
        role: on === null ? undefined : 'switch', 'aria-checked': on ?? undefined,
        'aria-busy': busy, disabled: busy || (!error && on === null),
        onClick: control.toggle,
      }, !compact && h('span', null, error ? '重新读取' : busy ? '切换中' : on === null ? '读取中' : on ? '已开启' : '已关闭'),
      error ? icon('refresh') : h('span', { className: 'cue-track' }))
    }

    function Header({ control, open }) {
      const state = React.useSyncExternalStore(control.header, control.snapshot)
      const [failed, setFailed] = React.useState(false)
      return h('div', { className: 'cue-ui cue-header' },
        h('style', null, commonCss),
        open ? h('button', {
          type: 'button', className: 'cue-open', title: failed ? '右栏打开失败，点击重试' : '查看本章进度与待办',
          'aria-label': failed ? '重试打开故事总控侧栏' : '打开故事总控侧栏',
          onClick: async () => {
            try { await open(); setFailed(false) } catch { setFailed(true) }
          },
        }, icon(failed ? 'alert' : 'book'), failed ? '重试' : '故事总控') : h('span', { className: 'cue-open' }, '故事总控'),
        h(ModeSwitch, { control, state, compact: true }))
    }

    const steps = {
      preflight: ['准备本章', '检查需要的插件，整理本章可用的创作资料。'],
      write: ['写正文', '先在对话里读稿，确认内容后再保存正文。'],
      segment: ['登记段落', '把最后一段交给拍板台，核对它与本章正文是否一致。'],
      verify: ['核对全稿', '用同一份最新正文检查本章要求，修改后要重新核对。'],
      digest: ['更新记忆', '将本章交给记忆插件，确认内容已保存。预览不算完成。'],
      close: ['收尾', '回查已登记的正文和检查结果，确认没有未决分支。'],
    }
    const plugins = { beat: '拍板', fade: '记忆', voice: '文风', fanfic: '同人' }
    function stepLabel(run, step) {
      if (run.state === 'blocked' && step.id === 'preflight') return '缺少插件'
      if (step.verified === false) return '待核实'
      if (step.state === 'done') return '已完成'
      if (run.state === 'aborted') return '已中止'
      if (step.id !== run.current) return '待进行'
      if (step.state === 'failed') return '需处理'
      return run.state === 'awaiting_author' ? '等你决定' : '进行中'
    }

    function Timeline({ run }) {
      const done = run.steps.filter(step => stepLabel(run, step) === '已完成').length
      return h('section', { 'aria-label': '章节进度' },
        h('div', { className: 'cue-line cue-section' }, h('strong', null, '章节进度'),
          h('span', { className: 'cue-count' }, done, ' / ', run.steps.length)),
        h('ol', { className: 'cue-list' }, run.steps.map((step, i) => {
          const label = stepLabel(run, step)
          const finished = label === '已完成'
          const current = !finished && step.id === run.current && run.state !== 'aborted'
          const warn = ['缺少插件', '待核实', '需处理', '等你决定'].includes(label)
          const [name, hint] = steps[step.id]
          return h('li', { key: step.id, 'aria-current': current ? 'step' : undefined,
            className: finished ? 'is-done' : warn ? 'is-warn' : current ? 'is-current' : '' },
          h('details', null,
            h('summary', null,
              h('span', { className: 'cue-index' }, finished ? icon('check', 14) : i + 1),
              h('span', { className: 'cue-label' }, name),
              h('span', { className: 'cue-tag' }, label), icon('chevron', 14)),
            h('p', null, step.verified === false ? '只收到完成声明，还没有核实产物。请让 AI 补齐证据后再收尾。' : hint)))
        })))
    }

    function CopyAction({ text, label }) {
      const [feedback, setFeedback] = React.useState(null)
      const active = feedback?.text === text ? feedback.status : ''
      React.useEffect(() => {
        if (active !== 'ok') return
        const timer = setTimeout(() => setFeedback(null), 2400)
        return () => clearTimeout(timer)
      }, [active, text])
      return h(React.Fragment, null,
        h('button', { type: 'button', className: 'cue-action', disabled: !text, title: text || '请先填写有效内容',
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(text)
              setFeedback({ text, status: 'ok' })
            } catch { setFeedback({ text, status: 'manual' }) }
          } }, icon(active === 'ok' ? 'check' : 'copy'), active === 'ok' ? '已复制，粘贴到对话中' : label),
        h('span', { role: 'status', className: 'cue-sub' },
          active === 'manual' ? '剪贴板不可用，请手动复制下方内容。' : ''),
        active === 'manual' && h('textarea', {
          readOnly: true, 'aria-label': '手动复制', value: text, rows: 4, onFocus: e => e.target.select(),
        }))
    }

    function Start({ book, chapter }) {
      const [value, setValue] = React.useState(book ? String(chapter) : '')
      const valid = book ? /^[1-9]\d{0,3}$/.test(value) : !!value.trim() &&
        !/[\\/:*?"<>|\u0000-\u001f]/.test(value) && !['.', '..'].includes(value.trim())
      const command = book
        ? '请先核对当前会话绑定的作品，用 cue_run 开始第' + value + '章。告诉我有哪些未决分支、可用资料和本章要解决的问题，等我确认再动笔。'
        : '/cue scope init ' + value.trim()
      return h(React.Fragment, null,
        h('label', { className: 'cue-field' }, book ? '章节序号' : '作品名称',
          h('input', { value, maxLength: book ? 4 : 80, placeholder: book ? '1–9999' : '输入书名',
            inputMode: book ? 'numeric' : 'text', onChange: e => setValue(e.target.value) })),
        !valid && value && h('p', { role: 'alert' }, book ? '请输入 1 到 9999 的整数。' : '书名不能含有路径符号或仅含空格。'),
        h(CopyAction, { text: valid ? command : '', label: book ? '复制开章提示' : '复制建书命令' }))
    }

    function Next({ panel, on, openBeat }) {
      const { book, scope, run } = panel
      const [failed, setFailed] = React.useState(false)
      const card = (title, message, action, warn = false) => h('section', {
        className: 'cue-next' + (warn ? ' cue-warn' : ''), 'aria-label': '下一步',
      }, h('strong', null, title), h('p', null, message), action)
      if (scope === 'changed') return card('作品绑定已变化', '请回到原工作区，或新建会话核对当前作品。', null, true)
      if (scope === 'unavailable') return card('先选择工作区', '选择存放这本书的文件夹，再刷新面板。')
      if (scope === 'multi') return card('多书工作区仅供查看', '请为要创作的作品单独打开一个工作区。此处不能启动新章。')
      if (!book) return card('先告诉总控你在写哪本书', '把命令粘贴到对话并发送，将当前工作区绑定到这本书。', h(Start))
      if (on !== true) return card(on === false ? '开启后再继续' : '等待读取开关',
        '总控影响本会话的拍板、记忆、文风和同人检查。关闭会保留已有进度。')
      if (!run || ['completed', 'aborted'].includes(run.state)) {
        const chapter = run?.state === 'completed' ? run.chapter + 1 : run?.chapter ?? 1
        return card(run ? run.state === 'completed' ? '本章已收尾' : '本章已中止' : '准备开章',
          '把提示粘贴到对话中，让 AI 先梳理未决分支，等你确认再动笔。',
          h(Start, { book, chapter: Math.min(chapter, 9999) }))
      }
      if (run.state === 'blocked') return card('开章受阻', '请先检查' + run.missing.map(k => plugins[k]).join('、') + '插件是否就绪，再重新开章。', null, true)
      if (run.state === 'awaiting_author') {
        const pending = run.waiting === 'beat-pending'
        const title = pending ? (run.count > 1 ? '有 ' + run.count + ' 个选择等你决定' : '等你拍板') : '等待确认'
        const message = pending ? (run.decision || '请先到拍板台处理未决分支。')
          : run.waiting === 'beat-unavailable' ? '暂时读不到拍板状态，请检查拍板插件后再继续。' : '先在对话中确认这个步骤，再请 AI 恢复本章。'
        const button = pending && openBeat && h('button', {
          type: 'button', className: 'cue-action', onClick: async () => {
            try { await openBeat(); setFailed(false) } catch { setFailed(true) }
          },
        }, failed ? '重试打开拍板台' : '去拍板台', icon('arrow'))
        return card(title, message, pending ? h(React.Fragment, null, button,
          h('p', { className: 'cue-sub' }, '在拍板台决定后，回到对话请 AI 恢复本章。')) : null, true)
      }
      const unverified = run.steps.find(step => step.verified === false)
      if (unverified) {
        const name = steps[unverified.id][0]
        return card(name + '待核实', 'AI 已报告完成，但总控还没核实这一步。收尾前需要补齐凭据。',
          h(CopyAction, { label: '复制核实提示',
            text: '请用 cue_status 检查第' + run.chapter + '章的「' + name + '」缺哪些凭据，核对当前正文与登记结果，再说明如何补齐。不要直接改稿或重复登记。' }), true)
      }
      const retry = run.state === 'failed' || run.error
      return card(retry ? '需要处理 · ' + steps[run.current][0] : '下一步 · ' + steps[run.current][0],
        retry ? '请让 AI 核对失败原因和当前稿，确认修复办法后再继续。' : steps[run.current][1],
        h(CopyAction, { label: retry ? '复制排查提示' : '复制继续提示',
          text: '请先用 cue_status 核对当前作品与第' + run.chapter + '章的进度，' +
            (retry ? '说明失败原因、受影响的内容和恢复办法。' : '说明「' + steps[run.current][0] + '」还缺什么，给我下一步建议。') +
            '不要代选、改稿或跳过检查。' }), !!retry)
    }

    // A small landscape stays decorative. Status is always present as text.
    function Landscape() {
      return h('svg', { className: 'cue-art', viewBox: '0 0 140 85', 'aria-hidden': true },
        h('circle', { cx: 98, cy: 24, r: 13, fill: '#e6a259' }),
        h('path', { d: 'M0 85 50 42l13 6 20-20 11 13 13-6 33 25v25', fill: 'currentColor', opacity: .18 }),
        h('path', { d: 'M0 85Q31 76 53 59L66 63 82 52 96 56 124 40 140 49V85', fill: 'currentColor', opacity: .32 }),
        h('path', { d: 'M5 85Q50 72 82 69T140 55V85', fill: 'currentColor', opacity: .58 }),
        h('path', { d: 'M33 30q4 0 6 3 1-4 6-5m5-10q3 0 5 2 1-3 4-4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }))
    }

    function Panel({ control, openBeat }) {
      const state = React.useSyncExternalStore(control.pane, control.snapshot)
      const { panel, on, error, panelError, loading } = state
      const run = panel?.run
      const key = JSON.stringify([panel?.book, run?.chapter, run?.state, run?.current])
      return h('div', { className: 'cue-ui cue-pane', role: 'region', 'aria-label': '故事总控' },
        h('style', null, commonCss + panelCss),
        h('div', { className: 'cue-bar cue-line' },
          h('strong', null, '本会话总控'),
          h(ModeSwitch, { control, state }),
          h('button', { type: 'button', className: 'cue-refresh', title: '刷新进度', 'aria-label': '刷新进度',
            disabled: loading || state.busy, onClick: control.refresh }, icon('refresh'))),
        h('div', { className: 'cue-body' },
          error && h('p', { className: 'cue-error', role: 'alert' }, '开关状态未知。', error),
          panelError ? h('p', { className: 'cue-error', role: 'alert' }, panelError) :
          !panel ? h('p', { role: 'status' }, '正在读取本章…') :
          h(React.Fragment, null,
            h('div', { className: 'cue-cover' },
              h(Landscape),
              h('div', { className: 'cue-book' }, icon('book'), h('span', null, panel.book || '当前工作区')),
              h('h2', null, run ? '第 ' + run.chapter + ' 章' : panel.book ? '尚未开章' : '尚未绑定'),
              run?.chars != null && h('div', { className: 'cue-sub' }, '已登记 ' + run.chars.toLocaleString('zh-CN') + ' 字')),
            h(Next, { key, panel, on, openBeat }),
            run && h(Timeline, { key: panel.book + run.chapter, run }),
            run?.required.length > 0 && h('p', { className: 'cue-foot' }, '本章需要 · ', run.required.map(k => plugins[k]).join('、')),
            h('details', { className: 'cue-help' },
              h('summary', null, '总控影响哪些工具？', icon('chevron', 14)),
              h('p', null, '开启后，本会话可调度已安装的拍板、记忆、文风与同人插件。关闭后停止调度，保留章节进度和插件偏好。复制提示不会发送消息。')))))
    }
    const commonCss = `
.cue-ui{--line:color-mix(in srgb,currentColor 14%,transparent);--soft:color-mix(in srgb,currentColor 5%,transparent);--ink:color-mix(in srgb,currentColor 74%,transparent);--pine:color-mix(in srgb,#159682 63%,currentColor);--wash:color-mix(in srgb,#159682 10%,transparent);--rust:color-mix(in srgb,#db8a21 63%,currentColor);color:inherit;font-family:inherit;font-size:13px;line-height:1.55}
.cue-ui,.cue-ui *{box-sizing:border-box}
.cue-ui button,.cue-ui summary{font:inherit;color:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;background:none;border:0;padding:0;min-width:0;-webkit-app-region:no-drag}
.cue-ui button:not(:disabled):hover,.cue-ui summary:hover{background-color:var(--soft)}
.cue-ui button:disabled{opacity:.6;cursor:wait}
.cue-ui :is(button,summary,input,textarea):focus-visible{outline:2px solid var(--pine);outline-offset:-2px}
.cue-ui svg{flex:none}
.cue-header{display:inline-flex;align-items:stretch;height:30px;white-space:nowrap;font-size:12px;border-radius:9px;border:1px solid var(--line);margin-right:5px;flex-shrink:0}
.cue-header .cue-open{padding:0 9px;display:flex;align-items:center;gap:5px;border-radius:8px 0 0 8px}
.cue-header .cue-switch{border-left:1px solid var(--line);width:42px;border-radius:0 8px 8px 0}
.cue-ui .cue-switch[aria-checked=true],.cue-header:has([aria-checked=true]) .cue-open{color:var(--pine)}
.cue-switch .cue-track{display:flex;padding:3px;background:color-mix(in srgb,currentColor 42%,transparent);border-radius:10px;width:26px;height:16px}
.cue-switch .cue-track:before{content:"";background:#fff;border-radius:50%;width:10px;height:10px;box-shadow:0 1px 2px #0002}
.cue-switch[aria-checked=true] .cue-track{background:#137f70;justify-content:flex-end}
.cue-switch:not([aria-checked]) .cue-track{justify-content:center}
`
    const panelCss = `
.cue-pane{height:100%;min-height:0;display:flex;flex-direction:column;overflow-wrap:anywhere;container-type:inline-size}
.cue-pane p,.cue-pane h2,.cue-pane ol{margin:0;padding:0;font-family:inherit}
.cue-pane .cue-line{display:flex;align-items:center;gap:6px}
.cue-pane .cue-bar{padding:8px 12px 8px 16px;border-bottom:1px solid var(--line);flex-wrap:wrap}
.cue-bar strong,.cue-section strong{margin-right:auto;font-weight:600}
.cue-bar .cue-switch,.cue-bar .cue-refresh{border-radius:7px;font-size:12px;height:32px;padding:0 7px}
.cue-bar .cue-refresh{width:32px;color:var(--ink)}
.cue-body{padding:16px;overflow:auto;overscroll-behavior:contain;flex:1;min-height:0}
.cue-body>*{max-width:520px;margin-inline:auto}
.cue-cover{background:var(--wash);padding:17px 16px 18px;position:relative;isolation:isolate;border-radius:13px;overflow:hidden}
.cue-art{width:46%;max-width:150px;position:absolute;bottom:0;right:0;color:var(--pine);z-index:-1}
.cue-cover .cue-book{display:flex;align-items:center;gap:7px;font-weight:500;color:var(--pine);max-width:73%}
.cue-cover h2{font-size:22px;line-height:1.35;letter-spacing:.02em;margin-top:9px;font-weight:650;max-width:65%}
.cue-pane .cue-sub{color:var(--ink);font-size:12px;margin-top:6px;display:block}
.cue-pane .cue-sub:empty{display:none}
.cue-next{padding:17px 2px 18px;border-bottom:1px solid var(--line)}
.cue-next strong{font-size:15px;font-weight:600}
.cue-warn strong{color:var(--rust)}
.cue-pane p{color:var(--ink);margin-top:6px}
.cue-pane .cue-error{padding:12px;color:var(--rust);margin-bottom:12px;background:var(--soft);border-radius:8px}
.cue-pane .cue-action{margin-top:13px;width:100%;border:1px solid transparent;background:#126f61;color:white;min-height:36px;font-weight:500;border-radius:8px;padding:7px 10px}
.cue-pane .cue-action:not(:disabled):hover{background:#0d5b50}
.cue-pane .cue-action:disabled{cursor:not-allowed}
.cue-pane .cue-action:focus-visible{outline-color:white;outline-offset:-4px}
.cue-field{display:flex;align-items:center;gap:10px;margin-top:13px;font-size:12px}
.cue-pane input,.cue-pane textarea{display:block;flex:1;min-width:0;width:100%;padding:7px 9px;background:var(--soft);border:1px solid var(--line);border-radius:7px;font:inherit;color:inherit;user-select:text}
.cue-pane textarea{resize:vertical;margin-top:6px}
.cue-section{margin:16px auto 5px}
.cue-count,.cue-tag,.cue-foot{font-size:12px;color:var(--ink);font-variant-numeric:tabular-nums}
.cue-list{list-style:none}
.cue-list li{position:relative}
.cue-list li:not(:last-child):before{content:"";position:absolute;width:1px;top:32px;bottom:-10px;left:14px;background:var(--line);pointer-events:none}
.cue-pane summary{min-height:42px;padding:5px 4px;list-style:none;text-align:left;border-radius:7px}
.cue-pane summary::-webkit-details-marker{display:none}
.cue-pane details[open]>summary>svg{transform:rotate(180deg)}
.cue-index{flex:none;display:grid;place-items:center;width:21px;height:21px;border-radius:50%;font:500 11px system-ui;border:1px solid var(--line);color:var(--ink);margin-right:4px}
.cue-label{margin-right:auto}
.cue-list .is-done .cue-index{background:var(--wash);border:0;color:var(--pine)}
.cue-list .is-current .cue-index{background:#126f61;border:0;color:white}
.cue-list .is-current :is(.cue-tag,.cue-label){font-weight:600;color:var(--pine)}
.cue-list .is-warn :is(.cue-tag,.cue-index){color:var(--rust);font-weight:600}
.cue-list .is-warn .cue-index{border-color:currentColor}
.cue-list p{font-size:12px;margin:0 8px 10px 35px}
.cue-pane .cue-foot{margin:12px auto 0;padding:10px 12px;background:var(--soft);border-radius:8px}
.cue-help{margin-top:12px;color:var(--ink);font-size:12px}
.cue-help summary{justify-content:space-between}
.cue-help p{color:inherit}
@container (max-width:285px){.cue-body{padding:10px}.cue-cover{padding:12px}.cue-cover h2{font-size:18px}.cue-bar{gap:1px}.cue-pane .cue-bar{padding:6px 8px}.cue-list summary{gap:3px}.cue-art{width:40%}}
`

    return {
      inject: ['slots', 'remote'],
      async apply(ctx) {
        try {
          const dispose = await ctx.remote.$mount(TYPERT_REMOTE)
          if (typeof dispose === 'function') ctx.effect(() => () => dispose())
        } catch (error) {
          console.error('[novel-conductor] remote mount 失败', error)
        }

        // Header availability is independent of the optional sidebar service.
        const controllers = new Map()
        let navigation = null
        const navListeners = new Set()
        const subscribe = fn => { navListeners.add(fn); return () => navListeners.delete(fn) }
        function setNavigation(api) {
          navigation = api
          for (const notify of navListeners) notify()
        }
        function View({ sessionId, pane }) {
          const sid = sessionIdOf(sessionId)
          const nav = React.useSyncExternalStore(subscribe, () => navigation)
          if (!sid) return pane ? h('p', null, '请先打开会话。') : null
          if (!controllers.has(sid)) {
            controllers.set(sid, createController(ctx, sid, () => controllers.delete(sid)))
          }
          const control = controllers.get(sid)
          return pane ? h(Panel, { key: sid, control, openBeat: nav?.openBeat() })
            : h(Header, { key: sid, control, open: nav?.open })
        }
        ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'dsh-novel-conductor-mode', order: 34,
          inject: sessionId => ({ sessionId }),
        }, View)))

        const seat = ctx.inject?.(['sidebarRightTabs', 'sidebarRight'], scoped => {
          const tabs = scoped.get('sidebarRightTabs')
          const right = scoped.get('sidebarRight')
          if (!tabs || !right) return
          scoped.effect(() => tabs.register({
            id: TAB_ID, kind: KIND, priority: 'extension',
            title: () => '故事总控',
            guide: [{ id: TAB_ID, order: 12, title: () => '故事总控',
              description: () => '查看本章进度、待确认的选择和下一步' }],
          }))
          scoped.effect(() => scoped.slots.inject('sidebar.right.pane.tab', () => scoped.slots.register({
            name: 'sidebar.right.pane.tab', key: TAB_ID, inject: sessionId => ({ sessionId, pane: true }),
          }, View)))
          scoped.effect(() => {
            setNavigation({
              open: () => right.openTab(KIND),
              openBeat: () => tabs.get?.('novel-beat') ? () => right.openTab('novel-beat') : null,
            })
            return () => setNavigation(null)
          })
        })
        if (typeof seat === 'function') ctx.effect(() => () => seat())
      },
    }
  },
})
