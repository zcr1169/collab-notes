// DSH Host 插件入口：注入规则、交接摘要、agent_md 工具，并守卫/卡住未记账的文件写入。
import { randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import {
  bootstrapWorkspace,
  cleanWorkspaceTemp,
  createWorkspaceTemp,
  describeWorkspace,
  forbiddenJunkWriteReason,
  forbiddenWriteReason,
  inspectWorkspace,
  lintWorkspace,
  pickRegisteredRoot,
  readHandoffs,
  recordDebt,
  recordStep,
  resolveWorkspaceRoot,
  subprojectForPath,
} from './lib/workspace.js'
import {
  BASE_RULES,
  renderHandoffReport,
  renderLintReport,
  renderPreWriteDebt,
  renderStatusReport,
  renderTurnStoppingNudge,
  renderWorkspaceSnapshot,
} from './lib/prompt.js'

export const name = 'collab-notes'
export const inject = ['tools', 'systemPrompt']

const TOOL_NAME = 'agent_md'
const SECTION_NAME = 'collab-notes:agent-md-rules'
const ACTIONS = ['status', 'bootstrap', 'record', 'handoff', 'temp']

const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: 'status：检查判定/冲突/滞后/整洁并附交接摘要；handoff：只读读取交接摘要；bootstrap：首次创建根 agent.md；record：增量追加步骤并自动更新交接摘要；temp：创建/查询/清理本工作区+实验/子项目的系统临时隔离目录。',
    },
    stage: { type: 'string', description: 'record 必填：目标与阶段。' },
    completed: { type: 'string', description: 'record 必填：已完成事项。' },
    decisions: { type: 'string', description: 'record 必填：关键决策、结论、排错；失败或中断时写原因与已尝试方案。' },
    files: { type: 'string', description: 'record 必填：新增或修改的文件、命令/接口。' },
    next: { type: 'string', description: 'record 必填：下一步与待办；会进入交接摘要的“下一步与待办”。' },
    risks: { type: 'string', description: 'record 必填：风险、阻塞、注意事项。' },
    status: {
      type: 'string',
      enum: ['进行中', '已完成', '失败/中断'],
      description: 'record 可选：步骤状态，默认进行中。',
    },
    title: { type: 'string', description: 'record 可选：简短步骤标题。' },
    experiment: {
      type: 'string',
      description: '多实验工作区或单项目子项目模式使用：会话在实验/子项目目录内时只能省略或填当前名称；record 在根目录可指定现有 labN/子项目目录名，省略则多实验报错、子项目模式写共享「项目记录」；temp 在根目录可指定现有 labN/子项目，省略时多实验报错、子项目模式用共享 single 目录；handoff 在根目录可省略（读全部）或指定一个。无子项目的单项目不要填。',
    },
    cleanup: {
      type: 'boolean',
      description: 'temp 可选：true 时清理本工作区+实验的隔离临时目录；默认 false 创建/查询。其他 action 不使用。',
    },
  },
  required: ['action'],
  additionalProperties: false,
}

const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string', enum: ACTIONS },
    message: { type: 'string' },
  },
  required: ['ok', 'action', 'message'],
  additionalProperties: false,
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function sessionCwd(ctx, session) {
  if (session === undefined || session === null) return undefined
  const workingDirectory = ctx.get('workingDirectory')
  if (workingDirectory !== undefined) return workingDirectory.get(session)
  if (typeof session.header?.cwd === 'string' && session.header.cwd !== '') return session.header.cwd
  return undefined
}

function cwdFor(ctx, agent) {
  return sessionCwd(ctx, agent?.session)
    ?? ctx.get('workingDirectory')?.defaultDirectory
    ?? process.cwd()
}

function fallbackCwd(ctx) {
  return ctx.get('workingDirectory')?.defaultDirectory ?? process.cwd()
}

/** 优先从 DSH 已登记工作区取最具体的根，供扫描与写入共用；无可用注册表时回退路径启发式。 */
function workspaceOptions(ctx, cwd) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return {}
  try {
    const workspaceRoot = pickRegisteredRoot(cwd, registry.list())
    return workspaceRoot === undefined ? {} : { workspaceRoot }
  } catch {
    return {}
  }
}

function parseArgs(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('agent_md 参数必须是对象，且包含 action。')
  }
  const action = raw.action
  if (!ACTIONS.includes(action)) {
    throw new Error(`agent_md.action 只能是：${ACTIONS.join('、')}。`)
  }
  return { action, args: raw }
}

/** 交接摘要的“来源”标签：短 agent/session id + 预设 + 当前模型（可用时）。 */
function sourceLabelFor(agent) {
  const parts = []
  const session = agent?.session
  if (typeof session?.id === 'string' && session.id !== '') {
    // 真实 SessionId 常以 "session-" 开头；去掉前缀再取前 8 位，避免来源全是 "session-"。
    const compactId = session.id.replace(/^session-/, '').slice(0, 8)
    parts.push(`agent ${compactId}`)
  }
  if (typeof session?.header?.agentPreset === 'string' && session.header.agentPreset !== '') {
    parts.push(`preset ${session.header.agentPreset}`)
  }
  let selection
  try {
    selection = agent?.model?.current?.()
  } catch {
    selection = undefined
  }
  if (selection === undefined) {
    try {
      selection = session?.requestHeader?.()?.config
    } catch {
      selection = undefined
    }
  }
  if (typeof selection?.provider === 'string' && typeof selection?.model === 'string') {
    parts.push(`${selection.provider}/${selection.model}`)
  }
  return parts.join(' · ') || undefined
}

const ACTIVE_STATE_ENV = 'COLLAB_NOTES_ACTIVE_STATE'
const ACTIVE_STATE_MAX_ENV = 'COLLAB_NOTES_ACTIVE_STATE_MAX'
const ACTIVE_STATE_MAX_LINES = 1000
const ACTIVE_STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** 活跃子项目持久化文件：默认在系统临时目录，可用 COLLAB_NOTES_ACTIVE_STATE 覆盖（测试用）。 */
function activeStateFile() {
  return process.env[ACTIVE_STATE_ENV] || path.join(os.tmpdir(), 'collab-notes-active.jsonl')
}

function activeRootKey(root) {
  let canonical = path.resolve(root)
  try { canonical = fs.realpathSync.native(canonical) } catch { /* 保留 resolve 结果 */ }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

/** 读取某会话上次 record 记住的活跃子项目；无记录、写共享清除或读取失败时返回 undefined。 */
function readPersistedSubproject(root, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  let text
  try { text = fs.readFileSync(activeStateFile(), 'utf8') } catch { return undefined }
  const key = activeRootKey(root)
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (line === '') continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (entry === null || typeof entry !== 'object') continue
    if (entry.root !== key || entry.session !== sessionId) continue
    return typeof entry.subproject === 'string' && entry.subproject !== '' ? entry.subproject : undefined
  }
  return undefined
}

/** 状态文件行数上限：默认 1000，可用环境变量覆盖（测试用）。 */
function activeStateMaxLines() {
  const raw = Number(process.env[ACTIVE_STATE_MAX_ENV])
  return Number.isFinite(raw) && raw >= 10 ? Math.floor(raw) : ACTIVE_STATE_MAX_LINES
}

/** 有界整理：每个 root+session 只保留最新一条，并丢弃超过 30 天的旧条目；同目录临时文件 + rename 原子替换。 */
function compactActiveState(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return }
  const lines = text.split('\n')
  if (lines.length <= activeStateMaxLines()) return
  const latest = new Map()
  const cutoff = Date.now() - ACTIVE_STATE_TTL_MS
  for (const raw of lines) {
    const line = raw.trim()
    if (line === '') continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.root !== 'string' || typeof entry.session !== 'string') continue
    if (typeof entry.at !== 'number' || entry.at < cutoff) continue
    const key = `${entry.root}\u0000${entry.session}`
    const prev = latest.get(key)
    if (prev === undefined || entry.at >= prev.at) latest.set(key, entry)
  }
  const next = [...latest.values()].sort((x, y) => x.at - y.at).map(entry => JSON.stringify(entry)).join('\n')
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  let fd
  try {
    fd = fs.openSync(temp, 'wx')
    fs.writeFileSync(fd, next === '' ? '' : `${next}\n`, 'utf8')
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, file)
  } catch {
    // 压缩失败不影响现有状态文件与 record。
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
    try { fs.unlinkSync(temp) } catch {}
  }
}

/** 追加一行状态；subproject 为 null 表示该会话改为写共享分节，清除活跃子项目。 */
function persistSubproject(root, sessionId, subproject) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  try {
    const file = activeStateFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify({ root: activeRootKey(root), session: sessionId, subproject: subproject ?? null, at: Date.now() })}\n`, 'utf8')
    compactActiveState(file)
  } catch {
    // 持久化失败不影响 record 本身；退化为仅内存记忆。
  }
}

function tempWhere(result) {
  if (result.experiment === null) return result.info.subprojectMode === true ? '单项目共享' : '单项目'
  return result.info.type === 'multi' ? `实验 ${result.experiment}` : `子项目 ${result.experiment}`
}

function buildTool(ctx, hooks = {}) {
  const inspectAgent = typeof hooks.inspectForAgent === 'function'
    ? hooks.inspectForAgent
    : (agent, cwd, options) => inspectWorkspace(cwd, options)
  return {
    name: TOOL_NAME,
    description: '按工作区协作规则维护唯一 agent.md：status 检查判定/冲突/滞后并附交接摘要；handoff 只读返回上一棒交接摘要（单项目、当前子项目/实验；根目录可读全部或指定 experiment）；bootstrap 建立根 agent.md（有 AGENTS.md 或子目录 agent.md 时先拒绝，须先合并再删）；record 把本步骤六字段增量写入当前实验/子项目分节，或单项目「项目记录」，并自动刷新该分节顶部的「### 交接摘要」与来源（agent id/preset/model）。多实验只许写当前实验分节；单项目子项目模式（根目录直属子目录含 package.json 等项目标记或已有同名 ## 分节）只写当前子项目分节，根目录用 experiment 指定子项目，省略写共享「项目记录」；无子项目的单项目不传 experiment。路径守卫禁止写入或生成 AGENTS.md、子目录 agent.md 以及明显垃圾/临时文件和 tmp/temp/logs/cache/backups 目录（工作区不是垃圾桶，自己的垃圾自己丢）。',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: value.message }]
      },
    },
    host: 'bound',
    async execute(rawArgs, exec) {
      const { action, args } = parseArgs(rawArgs)
      const cwd = cwdFor(ctx, exec.agent)
      if (typeof cwd !== 'string' || cwd === '') throw new Error('无法确定当前会话的工作区目录。')
      const options = workspaceOptions(ctx, cwd)
       if (action === 'status') {
         const data = inspectAgent(exec.agent, cwd, options)
         let message = `${renderStatusReport(data)}\n\n${renderLintReport(lintWorkspace(data))}`
         if (data.recordExists) {
           try {
             const handoffTarget = data.type === 'single' && data.subprojectMode === true ? (data.staleScope ?? undefined) : undefined
             message += `\n\n${renderHandoffReport(readHandoffs(cwd, handoffTarget, { ...options, info: data }))}`
           } catch (error) {
             message += `\n\n## 交接摘要\n- 读取失败：${errorText(error)}`
           }
         }
         return { ok: true, action, message }
       }
       if (action === 'handoff') {
         const data = inspectAgent(exec.agent, cwd, options)
         const message = renderHandoffReport(readHandoffs(cwd, args.experiment, { ...options, info: data }))
         return { ok: true, action, message }
       }
      if (action === 'temp') {
        if (args.cleanup !== undefined && typeof args.cleanup !== 'boolean') {
          throw new Error('agent_md.cleanup 必须是布尔值（true 清理 / false 创建或查询）。')
        }
         if (args.cleanup === true) {
           const result = cleanWorkspaceTemp(cwd, args.experiment, options)
           const where = tempWhere(result)
           return {
             ok: true,
             action,
             message: result.removed
               ? `已清理隔离临时目录（${where}）：${result.dir}`
               : `隔离临时目录不存在或已清理（${where}）：${result.dir}`,
           }
         }
         const result = createWorkspaceTemp(cwd, args.experiment, options)
         const where = tempWhere(result)
         const cleanupExample = result.experiment === null
          ? 'agent_md(action: "temp", cleanup: true)'
          : `agent_md(action: "temp", cleanup: true, experiment: "${result.experiment}")`
        return {
          ok: true,
          action,
          message: `已准备隔离临时目录（${where}）：${result.dir}\n请把缓存/日志/临时脚本/测试输出等放这里；结束时调用 ${cleanupExample} 清理（或手动清理内容）。`,
        }
      }
       if (action === 'bootstrap') {
         const result = bootstrapWorkspace(cwd, options)
         let message
         if (!result.created) {
           message = `根目录记录已存在，无需重复创建：${result.info.recordPath}。`
         } else if (result.info.type === 'multi') {
           message = `已建立根目录记录：${result.info.recordPath}。已按现有实验建立分节：${result.info.labs.map(lab => `## ${lab}`).join('、')}。`
         } else if (result.info.subprojectMode === true) {
           message = `已建立根目录记录：${result.info.recordPath}。已建立共享「项目记录」与子项目分节：${result.info.subprojects.map(name => `## ${name}`).join('、')}。`
         } else {
           message = `已建立根目录记录：${result.info.recordPath}。已建立「项目记录」分节。`
         }
         return { ok: true, action, message }
       }
       const result = recordStep(cwd, args, new Date(), { ...options, source: sourceLabelFor(exec.agent) })
      if (typeof hooks.onRecorded === 'function') hooks.onRecorded(exec.agent, result)
      return {
        ok: true,
        action,
        message: `已向 ${result.path} 的「## ${result.section}」分节追加步骤记录「${result.title}」，并自动更新该分节的交接摘要。下一步按规则继续；临时产物留在系统临时目录并记得清理。`,
      }
    },
  }
}

const PATH_STRING_KEYS = [
  'file_path', 'filepath', 'filePath', 'path', 'target_file', 'targetFile', 'target',
  'filename', 'fileName', 'file', 'destination', 'dest', 'to', 'new_path', 'newPath',
  'paths',
]
const SOURCE_PATH_KEYS = ['source', 'source_path', 'sourcePath', 'from']
const PATCH_TEXT_KEYS = ['patch', 'input', 'diff', 'patch_text', 'patchText']
const DESTRUCTIVE_TOOL_NAME = /(?:^|[_-])(?:delete|remove|unlink|rmdir)(?:$|[_-])/i
const EXPLICIT_WRITE_NAME = /(?:^|__|_)(?:write|edit|apply_patch|patch|str_replace|create_file|replace_in_file|multi_edit)(?:$|_)/i
const MUTATING_NAME = /(?:write|edit|patch|replace|create|save|append|insert|update|move|rename|copy|delete|remove|unlink|mkdir|rmdir|touch|upload|unzip|extract)/i
const READONLY_PREFIX = /^(?:read|get|list|glob|grep|search|find|stat|inspect|describe|show|view|query|count|check|exists|ls|cat|diff|compare|present|analyze|detect|peek)(?:_|$)/i
const SHELL_TOOL_NAME = /^(?:(?:ops_|tool_)?(?:bash|sh|zsh|pwsh|powershell|shell|terminal)(?:_|$)|(?:run_command|exec_command|execute_command)$)/i
const SHELL_MUTATION_PATTERNS = [
  /(?:^|[;&|()\s])(?:rm|rmdir|mv|cp|touch|mkdir|chmod|chown|ln|tee|truncate|dd|unzip|tar\s+-[a-z]*c)\s/i,
  /\bsed\b[^;\n]*\s-i(?:\s|$)/i,
  /\b(?:New-Item|Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|Compress-Archive|Expand-Archive)\b/i,
  // 重定向：> 或 >> 前必须是行首或空白/命令分隔符（可带 fd 数字）；排除 =>、->、>= 与 2>&1。
  /(?:^|[\s;&|()])(?:[0-9])?>{1,2}\s*(?!&)(?!=)\S/,
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|copyFileSync|renameSync|unlinkSync|rmSync|mkdirSync|rmtree|shutil\.(?:copy|move))\b/,
  /open\([^)]*,\s*['"](?:w|a|w\+|a\+|wb|ab)['"]/i,
]

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function shellCommandText(args) {
  if (typeof args === 'string') return args
  if (!isPlainObject(args)) return ''
  const parts = []
  for (const key of ['command', 'cmd', 'script', 'code', 'commands', 'commandLine']) {
    const value = args[key]
    if (typeof value === 'string') parts.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string') parts.push(item)
    }
  }
  return parts.join('\n')
}

/** 常见 shell 写文件命令的启发式识别；只读命令（pytest/git status 等）放行。 */
function isMutatingShellCommand(toolName, args) {
  if (typeof toolName !== 'string' || !SHELL_TOOL_NAME.test(toolName)) return false
  const command = shellCommandText(args)
  if (command.trim() === '') return false
  return SHELL_MUTATION_PATTERNS.some(pattern => pattern.test(command))
}

/** 从常见写工具的路径参数或补丁文本中提取可能写入的目标。 */
function writeTargets(args) {
  const targets = []
  if (!isPlainObject(args)) return targets
  for (const key of PATH_STRING_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') targets.push(value)
  }
  for (const key of ['files', 'paths']) {
    const value = args[key]
    if (!Array.isArray(value)) continue
    for (const item of value) {
      if (typeof item === 'string' && item.trim() !== '') targets.push(item)
      else if (isPlainObject(item) && typeof item.path === 'string' && item.path.trim() !== '') targets.push(item.path)
    }
  }
  for (const key of PATCH_TEXT_KEYS) {
    const text = args[key]
    if (typeof text !== 'string') continue
    const pattern = /^\*\*\* (?:Add File|Update File|Move to|Rename to|Copy to):\s*(.+?)\s*$/gm
    for (const match of text.matchAll(pattern)) targets.push(match[1])
  }
  return targets
}

function hasPathArguments(args) {
  if (!isPlainObject(args)) return false
  for (const key of [...PATH_STRING_KEYS, ...SOURCE_PATH_KEYS]) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return true
    if (Array.isArray(value) && value.some(item => typeof item === 'string' && item.trim() !== '')) return true
  }
  if (Array.isArray(args.files) && args.files.length > 0) return true
  return PATCH_TEXT_KEYS.some(key => typeof args[key] === 'string' && args[key].trim() !== '')
}

/** 任何可能修改工作区文件的工具（含 delete/move 等），用于欠账卡口与 dirty 跟踪。 */
function isFileMutatingTool(toolName, args) {
  const tool = typeof toolName === 'string' ? toolName : ''
  if (tool === TOOL_NAME || READONLY_PREFIX.test(tool)) return false
  if (EXPLICIT_WRITE_NAME.test(tool)) return true
  if (isMutatingShellCommand(tool, args)) return true
  return MUTATING_NAME.test(tool) && hasPathArguments(args)
}

/** 仅创建/修改/覆盖文件的工具；删除类留给「解决冲突时删除 AGENTS.md」，不参与路径守卫。 */
function isWriteLikeTool(toolName, args) {
  return typeof toolName === 'string'
    && !DESTRUCTIVE_TOOL_NAME.test(toolName)
    && isFileMutatingTool(toolName, args)
}

export function apply(ctx) {
  // 每个 agent 自己的「已成功写文件但尚未 record」状态（按对象隔离，随 agent 回收）。
  const dirtyAgents = new WeakMap()
  // 每个会话最近一次 record 命中的单项目子项目分节（根目录会话据此按子项目范围检测滞后）。
  const activeSubprojects = new WeakMap()
  /** 解析会话的活跃子项目：内存优先，其次系统临时目录中的持久化记录（重载/重启后恢复）。 */
  function activeSubprojectOf(session, info) {
    if (session === undefined || session === null) return undefined
    let remembered = activeSubprojects.get(session)
    if (remembered === undefined) {
      const persisted = readPersistedSubproject(info.root, session.id)
      if (persisted !== undefined && info.subprojects.includes(persisted)) {
        remembered = persisted
        activeSubprojects.set(session, persisted)
      }
    }
    return remembered !== undefined && info.subprojects.includes(remembered) ? remembered : undefined
  }
  // 1) 系统提示：所有会话可见。静态规则 + 当前工作区快照，同步只读，不阻塞组装。
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY') - 20,
    interpolate: false,
    text(context) {
      const session = context.session ?? context.agent?.session
      if (session === undefined) return BASE_RULES
       try {
         const cwd = sessionCwd(ctx, session) ?? fallbackCwd(ctx)
         const options = workspaceOptions(ctx, cwd)
         const described = describeWorkspace(cwd, options)
          let scope
          if (described.type === 'single' && described.subprojectMode === true) {
            scope = described.currentSubproject ?? activeSubprojectOf(session, described) ?? null
          }
         return `${BASE_RULES}\n\n${renderWorkspaceSnapshot(inspectWorkspace(cwd, { ...options, scope }))}`
       } catch (error) {
        return `${BASE_RULES}\n\n### 当前工作区快照\n- 自动识别失败：${errorText(error)}。请先人工核对根 agent.md 与违规文件。`
      }
    },
  })

  function rememberDirtyWrite(agent, toolName, args) {
    if (agent === undefined || agent === null) return
    const entry = dirtyAgents.get(agent) ?? { active: false, files: [] }
    entry.active = true
    for (const target of writeTargets(args)) {
      if (!entry.files.includes(target)) entry.files.push(target)
    }
    if (entry.files.length === 0) entry.files.push(`（${toolName}）`)
    dirtyAgents.set(agent, entry)
  }

  function ownDebt(agent) {
    const entry = dirtyAgents.get(agent)
    if (entry?.active !== true) return null
    return { kind: 'own', count: entry.files.length, files: entry.files.map(file => ({ path: file })) }
  }

  /** 子项目模式下的滞后范围：cwd 所在子项目 → 已记录的活跃子项目 → 本次会话 dirty 文件唯一命中的子项目 → 全局。 */
  function scopeFor(agent, info, cwd) {
    if (info.type !== 'single' || info.subprojectMode !== true) return undefined
    if (info.currentSubproject !== null) return info.currentSubproject
    const remembered = activeSubprojectOf(agent?.session, info)
    if (remembered !== undefined) return remembered
    const entry = dirtyAgents.get(agent)
    if (entry?.active === true) {
      const hits = new Set()
      for (const target of entry.files) {
        if (typeof target !== 'string' || target.trim() === '' || target.startsWith('（')) continue
        const name = subprojectForPath(info, path.resolve(cwd, target))
        if (name !== undefined) hits.add(name)
      }
      if (hits.size === 1) return [...hits][0]
    }
    return null
  }

  /** 先判定工作区与滞后范围，再扫描；子项目模式只统计本子项目目录内的滞后文件。 */
  function inspectForAgent(agent, cwd, options) {
    const described = describeWorkspace(cwd, options)
    const scope = scopeFor(agent, described, cwd)
    return inspectWorkspace(cwd, { ...options, scope })
  }

  /** 卡口欠账：冲突迁移期间放行；其余优先看本人 dirty，再看 mtime 启发式（覆盖 shell/外部改动）。 */
  function debtFor(agent, info) {
    if (info.agentsFiles.length > 0 || info.nestedAgentFiles.length > 0) return null
    return ownDebt(agent) ?? recordDebt(info, agent.session?.header?.createdAt)
  }

  // 2) 模型工具：安全地检查、初始化、交接读取、分节增量更新。
  ctx.tools.register(buildTool(ctx, {
    inspectForAgent,
    onRecorded(agent, result) {
      if (agent === undefined || agent === null) return
      dirtyAgents.delete(agent)
      if (result === undefined || result.type !== 'single') return
      const session = agent.session
      const root = typeof result.path === 'string' ? path.dirname(result.path) : undefined
      if (typeof result.experiment === 'string' && result.experiment !== '') {
        activeSubprojects.set(session, result.experiment)
        if (root !== undefined) persistSubproject(root, session?.id, result.experiment)
      } else {
        activeSubprojects.delete(session)
        if (root !== undefined) persistSubproject(root, session?.id, null)
      }
    },
  }))

  // 3) 直接写文件时的路径守卫：禁止写入工作区内 AGENTS.md、子目录 agent.md 与明显垃圾/垃圾目录；删除类放行以便清理。
  ctx.tools.guard((exec) => {
    if (!isWriteLikeTool(exec.name, exec.arguments)) return undefined
    const session = exec.agent?.session
    if (session === undefined) return undefined
    const cwd = cwdFor(ctx, exec.agent)
    const options = workspaceOptions(ctx, cwd)
    const root = resolveWorkspaceRoot(cwd, options)
    for (const target of writeTargets(exec.arguments)) {
      const reason = forbiddenWriteReason(root, cwd, target)
      if (reason !== undefined) return reason
      const junkReason = forbiddenJunkWriteReason(root, cwd, target)
      if (junkReason !== undefined) return junkReason
    }
    return undefined
  })

  // 4) 按 agent 跟踪成功的文件改动（不依赖固定工具名，兼容 MCP/不同预设的删除、移动等）。
  ctx.on('tools/result', (exec, result) => {
    if (exec.agent === undefined || exec.agent === null || result?.isError === true || exec.name === TOOL_NAME) return
    if (!isFileMutatingTool(exec.name, exec.arguments)) return
    rememberDirtyWrite(exec.agent, exec.name, exec.arguments)
  })

  const nudgedTurns = new WeakMap()

  // 5) 写入前卡口：本人有未记账改动或工作区 mtime 滞后时，先补记再继续写。
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === TOOL_NAME || exec.agent?.session === undefined || !isFileMutatingTool(exec.name, exec.arguments)) {
      return next()
    }
     try {
       const cwd = cwdFor(ctx, exec.agent)
       const options = workspaceOptions(ctx, cwd)
       const info = inspectForAgent(exec.agent, cwd, options)
       const debt = debtFor(exec.agent, info)
       if (debt !== null) return { kind: 'deny', reason: renderPreWriteDebt(info, debt) }
    } catch (error) {
      ctx.logger?.warn?.(`collab-notes: pre-execute check failed: ${errorText(error)}`)
    }
    return next()
  })

  // 6) 收尾卡口：回合即将结束时如果仍有欠账，steer 一次补记提醒；每个回合最多一次，避免死循环。
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (agent?.session === undefined || signal?.aborted) return
    if (nudgedTurns.get(agent) === turn) return
     try {
       const cwd = cwdFor(ctx, agent)
       const options = workspaceOptions(ctx, cwd)
       const info = inspectForAgent(agent, cwd, options)
       const debt = debtFor(agent, info)
       if (debt === null || signal?.aborted) return
      nudgedTurns.set(agent, turn)
      agent.steer({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: renderTurnStoppingNudge(info, debt) }],
        source: { kind: 'collab-notes:turn-stopping', turn, reason: debt.kind, fileCount: debt.count },
      })
    } catch (error) {
      ctx.logger?.warn?.(`collab-notes: turn-stopping check failed: ${errorText(error)}`)
    }
  })
}
