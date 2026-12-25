# dsh-novel-conductor（故事总控）

[![npm version](https://img.shields.io/npm/v/dsh-novel-conductor.svg)](https://www.npmjs.com/package/dsh-novel-conductor)
[![license](https://img.shields.io/npm/l/dsh-novel-conductor.svg)](https://github.com/DrizzleGig/dsh-novel-conductor/blob/main/LICENSE)
[![stars](https://img.shields.io/github/stars/DrizzleGig/dsh-novel-conductor.svg?style=social)](https://github.com/DrizzleGig/dsh-novel-conductor/stargazers)

> 谁上场、什么时候上，它排；戏怎么走，你定。

`dsh-novel-conductor` 是 DSH 小说插件系列的可选编排层，也是**书身份与工具网关**。它不写正文、不改 beat / fade / voice 的任何账本，只做六件事：

- **隔**：用 `book.json`/`bookId` 把不同小说、不同工作区隔开，按 agent 注册技能与工具；
- **排**：一章的 runbook 顺序（preflight → write → segment → verify → digest → close）；
- **控**：能力矩阵、前置条件、作者等待、失败与恢复；
- **锁**：每书写锁，`alive/dead/unknown` 三态，写工具自动取锁；
- **调**：`cue_tools` 发现、`cue_call` 调用第三方插件/MCP，不需要对方适配；
- **记**：每一步的真实收据与已核验产物引用。

没有 conductor，beat / fade / voice 仍可独立使用；装了 conductor，也不会让它们变成子模块。

## 会话头与右栏

进入已有会话后，点书本图标或“故事总控”查看本章，点旁边的小开关控制本会话的写作工具。打开面板不改变开关。宿主没有右栏服务时仍可用会话头开关。

- **第一次使用**。先确认工作区。输入书名，复制建书命令，粘贴到当前会话并发送。书名可包含空格。开启总控，选择章号，复制开章提示。发送前可以修改要求。
- **写到一半**。点进度中的任一步查看说明。只有本章需要的步骤才会出现。“待核实”表示 AI 已报告完成，但总控缺少核验凭据。此时先让 AI 说明缺什么。
- **等你拍板**。侧栏显示最近记录的待选问题。宿主已注册拍板台时可直接过去。决定后请 AI 恢复本章，刷新查看进度。复制提示不会自动发送、替你拍板或写入正文。
- **暂时断开**。状态未知时点击重试只会重新读取。也可以用 `/cue status` 核对。关闭总控保留已记录的章节进度。

## 本版本（v0.2.6）

> [0.2.6 更新记录与升级注意事项](CHANGELOG.md) · 在右栏查看本章进度与待办，分开操作查看和启停，减少长篇历史记录的重复读取。

- **书身份隔离**：`cue_scope` / `/cue scope` 的 `init`、`add`、`bind`、`status`；`book.json` + `bookId`，run 落到 `books/<bookId>/runs/`。
- **按 agent 注册**：`novel-conductor` 技能只在 `/cue on` 后进入当前会话；普通工作区会话看不到。
- **参数/路径门**：受管工具的 `book`/`bookId`/`dir` 必须与绑定一致；`write`/`edit` 不能越出书工作区。
- **每书写锁**：`cue_locks` 查看；写工具自动取锁；锁分 `alive/dead/unknown`，不自动抢。
- **第三方工具网关**：`cue_tools` 发现、`cue_call` 调用（含 MCP 与未适配插件）；`providers.json` 声明 `effects/stateScope`，未声明默认拒绝。
- **runbook 视图**：`cue_status({view:"runbook"})` 列出阶段、调用、技能与预算。
- **兄弟版本适配**：beat ≥0.12.0 / fade ≥0.8.0 / voice ≥0.4.0 / fanfic ≥0.4.0；矩阵新增 `version/minVersion/compatible`。
- 真实宿主测试使用隔离的 DSH Web、CLI 和本地脚本。自动化测试与宿主验收的范围见下文。

### v0.1.4（2026-11-21）

- **修：会话头按钮每 10 秒往对话里写一行「cue」**。`status` 只读 `novelConductor.isDriving(sessionId)`（`lib/cue-mode.js`），页面不可见时暂停轮询。
- 点按钮切开关仍走 `/cue on|off`：一次点击一行，是审计不是噪音。
- 测试 73 → **78**。

### v0.1.3（2026-11-21）

- **改名「故事总控」**：插件行、SKILL、命令文案与会话头按钮统一用这个名字；npm 包名仍是 `dsh-novel-conductor`。
- **它是本系列的总开关**：装了它以后——关着时 beat / fade / voice / fanfic **全部不工作**（哪怕它们自己的开关开着）；开着时四个都可用（哪怕它们自己的开关关着）。没装它时，四个插件照旧各按自己的开关。
- **会话头「故事总控」按钮**：点一下开/关，和 `/cue on|off` 是同一份实现。
- `/cue status` 第一行报开关状态，没有工作区、没有 run 也能答。

## 状态（0.2.6）

- 包版本 **0.2.6**，上一版为 0.2.5。线上版本见 [npm](https://www.npmjs.com/package/dsh-novel-conductor)。
- 7 个工具：`cue_run` / `cue_step` / `cue_status` / `cue_scope` / `cue_locks` / `cue_tools` / `cue_call`。
- 6 步 + 1 个等待态：`preflight → [await_author] → write → segment → verify → digest → close`。
- 两种形态：`assist`（有基线插件）与 `solo`（一个都没有）。
- run 按书落盘：`books/<bookId>/runs/<runId>/`；旧 `runs/<runId>` 仍可读。
- 收据以宿主 `tools/result(exec, result)` 为准，再通过 `novelBeat.getArtifact` / `novelFade.getArtifact` / `novelFade.getStatus` 回查。
- `node --test` 覆盖正文与收据绑定、岔路失效、跨书隔离、锁、开关和网关。
- **模拟验收**：2026-11-21 PASS（6/6 步、4 条收据、3 个产物），见 [模拟验收报告](docs/acceptance-simulated-2026-11-21.md)。这是确定性假服务 + 合成 `tools/result`，不是真实 DSH 宿主验收。
- **fanfic（只在同人任务里用）**：`required_capabilities` 不写 `fanfic` 时，conductor 连一次探测都不做；写了才读世界契约，`verify` 只认 `fic_check` 的 `pass:true`（`source:'canon'`、整数 `revision`）。
- **当前限制**。同一工作区多书写正文仍被阻止。尚未完成桌面端多插件整章验收、跨插件统一写锁、PTC 嵌套调用与锁自动回收。

### Codex 只读复审（2026-11-21）

桌面端 Codex 对 0.1.0 做了只读代码复审，指出 **4 条 blocker + 4 条 should-fix**；本版已全部处理并补了对应测试：

| 问题 | 处理 |
|---|---|
| `tools/result` 异步监听与 `cue_step` 竞态 | 监听器**同步入队** raw 事件，`cue_step` 先用 `flushPending` 落盘再读收据 |
| 跨工作区同名书同章收据可串账 | 收据记录 `dir/cwd`，`matchesRun` 要求与 run 的 cwd 一致 |
| `beat` 已回退产物仍可适配 | `getArtifact.segment.status === 'reverted'` 拒绝；`close` 再回读 `lastSegment` |
| `memo_digest` 预览被当成已落账 | 必须有 `receipt.artifactId + revision`，否则 `digest-not-committed` |
| `awaiting_author` 可直接绕过 | 暂停态拒绝 `cue_step(done)`，必须先 `cue_run({action:"resume"})` |
| 显式 `failed` 后无法恢复 | `failed` 不再算终态；`resume` 重置当前步骤 |
| 回退后幂等缓存返回旧成功 | 缓存绑定 `stepId + fingerprint + generation`，resume/revert 递增 generation |
| `/cue` 查默认目录而非 run 目录 | 命令优先 `activeRunOf(agent)` 的 cwd |

## 安装 / 启用

插件包含 DSH 宿主模块、会话头开关和右栏。部分市场条目仍沿用旧名“舞台监督”（Stage Manager），请认准包名 `dsh-novel-conductor`。本地开发可以用 `link:` 指向本仓库。

```json
"dsh-novel-conductor": "link:D:/Novel-gate/dsh-novel-conductor"
```

并把 `dsh-novel-conductor` 加进 `dsh.profile.bundles`，重启 DSH 或刷新宿主后生效。安装 npm 版本：

```bash
dsh plugin add dsh-novel-conductor
```

安装后可用 `/cue` 命令。单书工作区先 `/cue scope init <书名>`，多书工作区用 `/cue scope bind <书名>` 选书。执行 `/cue on` 后，当前会话才能使用 `cue_*` 和受管写作工具。

> 如果之前用 `link:` 安装过，重装时 pnpm 可能报 `ERR_PNPM_EPERM ... rename ...dsh-novel-conductor`：`node_modules` 里残留的 junction 挡住了原子替换。见 [安装故障排查](docs/install-troubleshooting.md)。

## 一章怎么走

```text
0. 首次 /cue scope init <书名>，已有多书工作区用 /cue scope bind <书名>。然后 /cue on。
1. cue_run({action:"start", book, chapter, required_capabilities:["beat","fade","voice"]})
   保存 run.runId。若 awaiting_author，等作者在 Beat 拍板后 resume。若 blocked，补齐能力再 start。
   需要外部工具时，在活动流程内用 cue_tools 发现，再用 cue_call({tool,args}) 调用。
2. 在对话中展示正文，再写入文件。分段时先展示开场、落稿、beat_segment 登记并 beat_plan 扫描。
   等待必要的作者决定，再展示并追加续段。全文落稿后提交
   cue_step({runId, stepId:"write", artifact:{path, chars, sha1}})。
3. beat_segment 登记尾段（一次写完则登记全文），用返回的 segment.id 提交
   cue_step({runId, stepId:"segment", artifact:{artifactId}})。
4. beat_plan 扫描最终正文。零决策章也要传 dir、book、chapter、beats:[]、reason 和 path 或 text。
   对同一份完整正文执行 beat_verify 和 voice_check，均带 dir、book、chapter。
   Voice 用 action:"lint" 和 text 或绝对 path。同人任务另加必需能力 fanfic，并在此步调用
   fic_check({root, project, chapter, source:"canon", text})，也可以用 file 代替 text。
   检查全部通过后提交 cue_step({runId, stepId:"verify"})。
5. memo_digest 开启原文贮存，等原文核验通过，提交 cue_step({runId, stepId:"digest", artifact:{artifactId}})。
6. cue_step({runId, stepId:"close"})。若 Beat 校验失效，先处理新增岔路，再按返回的步骤重新核验和沉淀。
```

`cue_status({view:"sheet"})` 随时看当前步骤、等待事项、预算与能力矩阵；`view:"runbook"` 看阶段/调用/技能。`cue_tools({query})` 发现当前可用工具，`cue_call({tool,args})` 调用未适配的第三方插件/MCP（需要先有活动 run）。

## 证据规则（0.1 的红线，0.2 继续）

1. **工具调用成功 ≠ 任务完成**。每一步必须由本 run、本 agent、本步骤窗口内的 `tools/result` 收据证明；没有收据的 `segment` 记为 `claimed`，`close` 会拒绝。
2. **`beat_verify` 失败仍可能 `ok:true`**。通过条件只能是 `verified === true`（或结构化 `pass:true`），并且两者不能互相矛盾。
3. **旧收据的 revision 可以小于当前账本 revision**。按 `artifactId` 回查，接受 `<=`，不做等值比较。
4. **收据必须绑定 agent / book / chapter / 步骤窗口**。事件里没有 cwd，conductor 用自己 run 的 cwd 和 agent 绑定；别的 agent、别的书、窗口外的收据一律丢弃。
5. **一个会话同一时间只允许一个活动 run**。避免同一 agent 的两个 run 串账；要换章先 `close` 或 `abort`。
6. **不写兄弟账本**。`run.json` 只存状态、步骤、收据引用与产物引用，不复制正文/简报/卡片。
7. **跨书拒收**。`run.bookId` 与当前会话绑定不一致时，`cue_step`/`cue_call` 拒绝；收据记录 `bookId`，旧 `runs/<runId>` 仍可读但不能当成新书 run。
8. **校验要绑定全文**。Beat、同人和 Voice 必须核验当前稿。已撤销或错稿的段落、失效的验章状态、后续失败的检查均不能用旧的成功记录代替。

## 数据布局

```text
<workspace>/.dsh-novel-conductor/
  book.json                    # { schemaVersion, bookId, book, title, createdAt }
  books.json                   # 多书工作区：{ schemaVersion, books:[...] }
  providers.json               # 可选：第三方工具 ProviderPolicy
  books/<bookId>/runs/<runId>/
    run.json                   # 状态机、能力矩阵、runbook、步骤、收据引用
    receipts.jsonl             # 宿主 tools/result + gateway 收据（正文/卡片正文被丢弃）
    events.jsonl               # conductor 自己的状态迁移
  locks/<resource>.lock        # 跨进程写锁
  sessions/<sessionId>.json    # 可选：多书绑定缓存
```

`run.json` 示例：

```jsonc
{
  "schemaVersion": 1, "runId": "run-…", "bookId": "bk-…", "book": "…", "chapter": 13,
  "state": "verifying", "currentStep": "verify",
  "capabilityMatrix": { "beat": { "installed": true, "on": null, "service": 1, "version": "0.12.1",
                                  "minVersion": "0.12.0", "compatible": true, "revision": 42, "ready": true } },
  "steps": [{ "id": "segment", "state": "done", "verified": true,
              "source": { "kind": "receipt", "tool": "beat_segment", "callId": "…" },
              "receipt": { "artifactId": "s-0013", "revision": 43, "hash": "sha256:…" } }],
  "committedArtifacts": [{ "kind": "beat", "artifactId": "s-0013", "revision": 43 }],
  "budget": { "chars": 1379, "segments": { "beat": 320, "fade": 804, "voice": 255 } }
}
```

## 能力矩阵与降级

| 状态 | 含义 | conductor 行为 |
|---|---|---|
| `installed:false` | 没有该服务 | 必需能力 → preflight `blocked`；非必需 → 不排该步 |
| `installed:true, ready:false` | 有服务但没书/没档案 | 必需能力 → `blocked`，reason 写明 no-book / no-profile |
| `installed:true, ready:true` | 可读 | 进入步骤 |
| `compatible:false` | 版本低于 minVersion | 仍可探测/显示，但不宣称已验证；升级兄弟包 |
| `on:null` | 0.1 无法从服务观测会话开关 | 如实显示 null，不猜；模型调不到工具时该步会停在缺收据 |

`solo` 形态只排 `preflight → write → close`，不伪造 beat/fade/voice 步骤。

## 开发

```bash
cd D:/Novel-gate/dsh-novel-conductor
node --test          # 自动化测试
npm run check        # node --check
npm run acceptance   # 模拟完整章节
npm run test:ui      # 无头 Edge 点击回归
```

集成测试使用相邻的 Beat、Fade、Voice、Fanfic 仓库。可将 `CONDUCTOR_BEAT_DIR` 设为另一份 Beat 仓库的根目录以复测兼容性。界面回归需在测试环境提供 React 18、React DOM 18、playwright-core 和 Edge，可用 `NODE_PATH` 指向现有依赖目录。运行 `npm run test:ui -- <输出目录>` 可保留截图。

主要测试包括

- `test/run-machine.test.js`：状态机、收据、close gate、resume/revert；
- `test/receipt.test.js` / `run-store.test.js` / `adapters.test.js`：纯函数与存储；
- `test/scope.test.js` / `locks.test.js` / `book-run.test.js` / `gateway.test.js` / `isolation.test.js`：书身份、锁、网关与作用域门；
- `test/integration/beat-receipt.test.js` 使用指定版本的 Beat 只读服务、临时账本和合成工具回执。
- `test/panel.test.mjs` 检查按书与会话隔离的摘要。`scripts/check-interactions.mjs` 在 Edge 中加载实际客户端，使用模拟宿主槽位和传输层，调用本插件的命令、工具和只读服务。

**验收范围**包括模拟整章流程、真实插件服务集成和无头 Edge 交互回归。在隔离的 DSH 0.3.0-rc.4 Web 宿主中，用本地脚本和合成资料验证了建书、开章、开关同步、关闭重开右栏和切换会话。此前的命令行整章测试见 0.2.5 记录。真实模型自主写章和桌面端四插件整章联动仍需单独验证。

## 设计依据

- 0.2.x 隔离与调度方案（工作区文件 `docs/方案-conductor-0.2.x-隔离与调度-2026-11-26.md`）：书身份、锁、网关、runbook 与验收矩阵。
- [适配契约（现实版）](docs/contract.md)：conductor 实际消费的 beat/fade/voice 形状与判定表。
- [发布前检查清单 0.2.0](docs/release-checklist-0.2.0.md)：已跑门禁与仍未完成的验收。
- `小说插件系列-conductor-v0.1-开工方案-2026-11-21.md`（Novel-gate 工作区 `docs/`）：本轮范围、切片与 gate。
- `小说插件系列-conductor-v0.1-开发方案.md`（Novel-gate 工作区 `docs/`）：conductor v1.1 的原始设计。
- `小说插件系列-五插件协作契约-v1.1.md`（Novel-gate 工作区 `docs/`）：理想契约，文档冻结、不建包。

## 和其他小说工具的区别

- conductor 管每章步骤与顺序（runbook）；beat 管剧情决策闸门；kit 原生包含总控/流程能力。
- conductor 不写正文，也不改其他插件的记录。
- **选型页**：<https://drizzlegig.github.io/dsh-novel-kit/>

## 共同作者

[@MiyueWinter](https://github.com/MiyueWinter) —— v0.1.0 文案、测试、设计与开发。

## 喜欢它？

如果「故事总控」帮你在长篇写作里把一章的步骤排顺、每一步都有据可查，欢迎在 [GitHub](https://github.com/DrizzleGig/dsh-novel-conductor) 点亮 ⭐，也欢迎 [Issue](https://github.com/DrizzleGig/dsh-novel-conductor/issues) 或 [PR](https://github.com/DrizzleGig/dsh-novel-conductor/pulls)。

## 许可证

MIT License，见 [LICENSE](LICENSE)。
