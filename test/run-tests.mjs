import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const moduleUrl = relative => pathToFileURL(path.join(pluginRoot, relative)).href
const ws = await import(moduleUrl('lib/workspace.js'))
const prompt = await import(moduleUrl('lib/prompt.js'))
const entry = await import(moduleUrl('index.js'))

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-notes-test-'))
// 测试期间把活跃子项目持久化文件隔离到本次临时夹具，结束后随 tempRoot 一起清理。
process.env.COLLAB_NOTES_ACTIVE_STATE = path.join(tempRoot, 'active-state.jsonl')
process.env.COLLAB_NOTES_ACTIVE_STATE = path.join(tempRoot, 'active-state.jsonl')
process.env.COLLAB_NOTES_ACTIVE_STATE_MAX = '20'
const extraTempDirs = []
let passed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`通过：${name}`)
  } catch (error) {
    console.error(`失败：${name}`)
    throw error
  }
}

function fixture(name) {
  const dir = path.join(tempRoot, name)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

function setPast(file, ms) {
  const d = new Date(Date.now() - ms)
  fs.utimesSync(file, d, d)
}

function sectionOf(text, title) {
  const start = text.indexOf(`## ${title}`)
  if (start === -1) throw new Error(`找不到分节 ${title}`)
  const next = text.indexOf('\n## ', start + 3)
  return text.slice(start, next === -1 ? text.length : next)
}

const base = {
  stage: '阶段 A',
  completed: '完成 A',
  decisions: '决策 A',
  files: '文件 A',
  next: '下一步 A',
  risks: '风险 A',
}
const fixedNow = new Date(2026, 11, 17, 8, 30, 0)

function createHarness(root) {
  const sections = []
  const tools = []
  const guards = []
  const listeners = new Map()
  const state = { root }
  const warnings = []
  const ctx = {
    logger: { warn(message) { warnings.push(message) } },
    systemPrompt: {
      getSectionOrder() { return 500 },
      section(definition) { sections.push(definition); return () => {} },
    },
    tools: {
      register(tool) { tools.push(tool); return () => {} },
      guard(fn) { guards.push(fn); return () => {} },
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    get(service) {
      if (service === 'workingDirectory') return { get: () => state.root, defaultDirectory: state.root }
      return undefined
    },
  }
  entry.apply(ctx)
  async function emit(event, ...args) {
    for (const fn of listeners.get(event) ?? []) await fn(...args)
  }
  return { ctx, sections, tools, guards, listeners, state, warnings, emit }
}

let agentSeq = 0
function makeAgent(root, createdAt = Date.now() - 60000, preset = 'ptc') {
  const steered = []
  const id = `agent-${String(++agentSeq).padStart(3, '0')}-1234567890`
  return {
    id,
    session: { id, header: { cwd: root, createdAt, agentPreset: preset } },
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    steer(message) { steered.push(message) },
    _steered: steered,
  }
}

async function preExecute(h, agent, name, args) {
  let nextCount = 0
  let decision
  for (const fn of h.listeners.get('tools/pre-execute') ?? []) {
    decision = await fn({ name, arguments: args, agent }, async () => {
      nextCount += 1
      return { kind: 'allow' }
    })
  }
  return { decision, nextCount }
}

async function toolResult(h, agent, name, args, isError = false) {
  await h.emit('tools/result', { name, arguments: args, agent }, { isError })
}

async function turnStopping(h, agent, turn) {
  for (const fn of h.listeners.get('agent/turn-stopping') ?? []) {
    await fn({ agent, turn, signal: new AbortController().signal })
  }
}

function runWorker(workerId, root) {
  const code = [
    'const ws = await import(process.env.WS_MODULE_URL)',
    'const root = process.env.TEST_ROOT',
    'const worker = process.env.WORKER_ID',
    'for (let i = 0; i < 6; i++) {',
    '  ws.recordStep(root, { stage: "并发锁", completed: `${worker}-${i}`, decisions: "并发追加", files: "test", next: "无", risks: "无", title: `${worker}-${i}` })',
    '}',
  ].join('\n')
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, WS_MODULE_URL: moduleUrl('lib/workspace.js'), TEST_ROOT: root, WORKER_ID: String(workerId) },
      // 受限沙箱不允许管道捕获子进程输出；用 inherit 让子进程直接继承 stderr。
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    child.on('error', reject)
    child.on('close', codeValue => {
      if (codeValue === 0) resolve()
      else reject(new Error(`worker ${workerId} 退出码 ${codeValue}`))
    })
  })
}

try {
  await test('单项目：交接摘要自动插入、覆盖更新、来源进入步骤', () => {
    const root = fixture('single')
    ws.bootstrapWorkspace(root)
    const recordPath = path.join(root, 'agent.md')
    assert.equal(ws.readHandoffs(root).entries[0].summary, undefined)
    ws.recordStep(root, { ...base, title: '第一步' }, fixedNow, { source: 'agent aaaaaaaa · preset ptc · p/m' })
    let content = fs.readFileSync(recordPath, 'utf8')
    let summary = ws.parseHandoff(content, '项目记录')
    assert.ok(summary.includes('- 来源：agent aaaaaaaa · preset ptc · p/m'))
    assert.ok(summary.includes('- 下一步与待办：下一步 A'))
    const section = sectionOf(content, '项目记录')
    assert.ok(section.indexOf('### 交接摘要') < section.indexOf('### 第一步'))
    assert.ok(section.includes('- 记录来源：agent aaaaaaaa · preset ptc · p/m'))
    assert.equal((content.match(/### 交接摘要/g) ?? []).length, 1)

    ws.recordStep(root, { ...base, completed: '完成 B', next: '下一步 B', title: '第二步' }, fixedNow, { source: 'agent bbbbbbbb' })
    content = fs.readFileSync(recordPath, 'utf8')
    summary = ws.parseHandoff(content, '项目记录')
    assert.ok(summary.includes('- 最近完成：完成 B'))
    assert.ok(summary.includes('- 下一步与待办：下一步 B'))
    assert.ok(!summary.includes('下一步 A'))
    assert.equal((content.match(/### 交接摘要/g) ?? []).length, 1)
    assert.ok(content.includes('### 第一步') && content.includes('### 第二步'))
    assert.equal((content.match(/<!-- collab-notes:handoff:start -->/g) ?? []).length, 1)
    assert.equal(ws.readHandoffs(root).entries[0].summary, summary)
    assert.match(prompt.renderHandoffReport(ws.readHandoffs(root)), /### 项目记录[\s\S]*最近完成：完成 B/)
    assert.throws(() => ws.readHandoffs(root, 'lab6'), /不要指定 experiment/)
    // readHandoffs 可复用已有 info（避免 status 重复扫描）。
    const info = ws.inspectWorkspace(root)
    assert.equal(ws.readHandoffs(path.join(os.tmpdir(), '不存在-但-info 已给出'), undefined, { info }).entries[0].summary, summary)
  })

  await test('多实验：交接摘要只改当前分节，其他实验字节不变', () => {
    const root = fixture('multi')
    fs.mkdirSync(path.join(root, 'lab6'), { recursive: true })
    fs.mkdirSync(path.join(root, 'lab7'), { recursive: true })
    const recordPath = path.join(root, 'agent.md')
    const originalLab7 = '## lab7\n\n### lab7 旧步骤\n- 保留我\n'
    write(recordPath, `# 多实验记录\n\n## lab6\n\n### lab6 旧步骤\n- 旧内容\n\n${originalLab7}`)
    ws.recordStep(path.join(root, 'lab6'), { ...base, title: 'lab6 新步骤' }, fixedNow, { source: 'agent 11111111' })
    let content = fs.readFileSync(recordPath, 'utf8')
    assert.equal(content.slice(content.indexOf('## lab7')), originalLab7)
    const lab6 = sectionOf(content, 'lab6')
    assert.ok(lab6.indexOf('### 交接摘要') < lab6.indexOf('### lab6 旧步骤'))
    assert.ok(lab6.includes('### lab6 新步骤') && lab6.includes('来源：agent 11111111'))
    assert.equal(ws.parseHandoff(content, 'lab7'), undefined)

    const lab6Before = sectionOf(content, 'lab6')
    ws.recordStep(root, { ...base, next: '下一步 lab7', title: 'lab7 新步骤', experiment: 'lab7' }, fixedNow, { source: 'agent 22222222' })
    content = fs.readFileSync(recordPath, 'utf8')
    assert.equal(sectionOf(content, 'lab6'), lab6Before)
    assert.ok(ws.parseHandoff(content, 'lab7').includes('下一步与待办：下一步 lab7'))
    assert.equal(ws.readHandoffs(path.join(root, 'lab6')).entries[0].section, 'lab6')
    assert.deepEqual(ws.readHandoffs(root).entries.map(e => e.section), ['lab6', 'lab7'])
    assert.ok(ws.readHandoffs(root).entries.every(e => typeof e.summary === 'string'))
    assert.throws(() => ws.readHandoffs(path.join(root, 'lab6'), 'lab7'), /只能读取/)
    assert.throws(() => ws.recordStep(path.join(root, 'lab6'), { ...base, experiment: 'lab7' }, fixedNow), /只能更新/)
  })

  await test('入口：handoff/status/来源/整洁/temp 参数', async () => {
    const root = fixture('entry')
    const h = createHarness(root)
    const agent = makeAgent(root)
    const tool = h.tools[0]
    assert.equal(entry.name, 'collab-notes')
    assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'bootstrap', 'record', 'handoff', 'temp'])
    assert.equal(tool.parameters.properties.cleanup.type, 'boolean')
    let res = await tool.execute({ action: 'status' }, { agent })
    assert.match(res.message, /尚未建立/)
    assert.match(res.message, /## 整洁检查/)
    res = await tool.execute({ action: 'bootstrap' }, { agent })
    assert.equal(res.ok, true)
    res = await tool.execute({ action: 'handoff' }, { agent })
    assert.match(res.message, /暂无交接摘要/)
    res = await tool.execute({ action: 'record', ...base, completed: '完成入口', title: '入口步骤' }, { agent })
    assert.match(res.message, /交接摘要/)
    res = await tool.execute({ action: 'handoff' }, { agent })
    assert.match(res.message, /## 交接摘要[\s\S]*### 项目记录[\s\S]*最近完成：完成入口/)
    assert.match(res.message, /来源：agent agent-00 · preset ptc · deepseek-account\/deepseek-flash/)
    const status = await tool.execute({ action: 'status' }, { agent })
    assert.match(status.message, /## 整洁检查[\s\S]*## 交接摘要[\s\S]*最近完成：完成入口/)
    const content = fs.readFileSync(path.join(root, 'agent.md'), 'utf8')
    assert.ok(content.includes('- 记录来源：agent agent-00 · preset ptc · deepseek-account/deepseek-flash'))
    await assert.rejects(() => tool.execute({ action: 'handoff', experiment: 'lab6' }, { agent }), /不要指定 experiment/)

    // temp：单项目创建/清理；只动隔离目录。
    const expected = ws.workspaceTemp(root)
    extraTempDirs.push(expected.dir)
    res = await tool.execute({ action: 'temp' }, { agent })
    assert.match(res.message, /已准备隔离临时目录（单项目）/)
    assert.ok(fs.existsSync(expected.dir))
    assert.ok(expected.dir.startsWith(path.join(os.tmpdir(), 'collab-notes')))
    write(path.join(expected.dir, 'scratch.txt'), 'x')
    res = await tool.execute({ action: 'temp', cleanup: true }, { agent })
    assert.match(res.message, /已清理隔离临时目录/)
    assert.equal(fs.existsSync(expected.dir), false)
    await assert.rejects(() => tool.execute({ action: 'temp', experiment: 'lab6' }, { agent }), /不要指定 experiment/)
    await assert.rejects(() => tool.execute({ action: 'temp', cleanup: 'yes' }, { agent }), /cleanup 必须是布尔值/)
  })

  await test('整洁检查与多实验 temp 隔离/清理', async () => {
    const root = fixture('lint')
    write(path.join(root, 'junk.tmp'), 'x')
    write(path.join(root, 'sub', 'debug.log'), 'x')
    write(path.join(root, 'backup.bak'), 'x')
    write(path.join(root, 'notes.txt~'), 'x')
    write(path.join(root, 'sub', 'module.pyc'), 'x')
    write(path.join(root, '.DS_Store'), 'x')
    write(path.join(root, 'Thumbs.db'), 'x')
    write(path.join(root, 'logs', 'keep.txt'), 'x')
    write(path.join(root, 'tmp', 'sample.txt'), 'x')
    fs.mkdirSync(path.join(root, '01_交付'), { recursive: true })
    fs.mkdirSync(path.join(root, '03_工具'), { recursive: true })
    const info = ws.inspectWorkspace(root)
    const lint = ws.lintWorkspace(info)
    for (const name of ['junk.tmp', 'sub/debug.log', 'backup.bak', 'notes.txt~', 'sub/module.pyc', '.DS_Store', 'Thumbs.db']) {
      assert.ok(lint.tempArtifacts.includes(name), name)
    }
    assert.ok(lint.tempDirs.includes('logs/') && lint.tempDirs.includes('tmp/'))
    assert.equal(lint.structureAdopted, true)
    assert.ok(lint.missingStandardDirs.includes('02_数据集'))
    assert.ok(!lint.missingStandardDirs.includes('01_交付'))
    assert.ok(lint.missingStandardDirs.includes('99_临时'))
    const report = prompt.renderLintReport(lint)
    assert.match(report, /可疑临时产物/)
    assert.match(report, /工作区临时\/日志目录/)
    assert.match(report, /单项目结构提示/)
    assert.match(report, /agent_md\(action: "temp"\)/)

    const multi = fixture('temp-multi')
    fs.mkdirSync(path.join(multi, 'lab6', 'src'), { recursive: true })
    fs.mkdirSync(path.join(multi, 'lab7'), { recursive: true })
    const byRoot = ws.createWorkspaceTemp(multi, 'lab7')
    const byLab = ws.createWorkspaceTemp(path.join(multi, 'lab6'))
    extraTempDirs.push(byRoot.dir, byLab.dir)
    assert.equal(byRoot.experiment, 'lab7')
    assert.equal(byLab.experiment, 'lab6')
    assert.notEqual(byRoot.dir, byLab.dir)
    assert.ok(byRoot.dir.endsWith('lab7') && byLab.dir.endsWith('lab6'))
    assert.throws(() => ws.workspaceTemp(multi), /需要 experiment/)
    assert.throws(() => ws.workspaceTemp(multi, 'lab99'), /未知实验/)
    assert.throws(() => ws.workspaceTemp(path.join(multi, 'lab6'), 'lab7'), /只能使用当前实验/)
    write(path.join(byLab.dir, 'artifact.txt'), 'x')
    ws.cleanWorkspaceTemp(path.join(multi, 'lab6'), 'lab6')
    assert.equal(fs.existsSync(byLab.dir), false)
    assert.ok(fs.existsSync(byRoot.dir))
    ws.cleanWorkspaceTemp(multi, 'lab7')
    assert.equal(fs.existsSync(byRoot.dir), false)
  })

  await test('跨预设、MCP 与 shell 写识别及路径守卫', async () => {
    const root = fixture('tools')
    const h = createHarness(root)
    const agent = makeAgent(root)
    const tool = h.tools[0]
    await tool.execute({ action: 'bootstrap' }, { agent })
    await tool.execute({ action: 'record', ...base, title: '基线' }, { agent })
    const guard = h.guards[0]

    assert.match(guard({ name: 'write', arguments: { file_path: 'AGENTS.md' }, agent }), /禁止写入.*AGENTS\.md/)
    assert.match(guard({ name: 'write_file', arguments: { path: 'src/AGENTS.md' }, agent }), /禁止写入.*AGENTS\.md/)
    assert.match(guard({ name: 'filesystem_write', arguments: { filePath: 'src/agent.md' }, agent }), /子目录.*agent\.md/)
    assert.match(guard({ name: 'mcp__fs__write_file', arguments: { path: 'lab6/agent.md' }, agent }), /子目录.*agent\.md/)
    assert.match(guard({ name: 'str_replace_editor', arguments: { path: 'src/agent.md' }, agent }), /子目录.*agent\.md/)
    assert.match(guard({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Add File: src/AGENTS.md\n+x\n*** End Patch' }, agent }), /禁止写入.*AGENTS\.md/)
    assert.match(guard({ name: 'move_file', arguments: { source: 'notes.md', destination: 'docs/AGENTS.md' }, agent }), /禁止写入.*AGENTS\.md/)
    assert.equal(guard({ name: 'delete_file', arguments: { path: 'AGENTS.md' }, agent }), undefined)
    assert.equal(guard({ name: 'remove_file', arguments: { file_path: 'sub/agent.md' }, agent }), undefined)
    assert.equal(guard({ name: 'write', arguments: { file_path: 'agent.md' }, agent }), undefined)
    assert.equal(guard({ name: 'move_file', arguments: { source: 'AGENTS.md', destination: 'archive/legacy.md' }, agent }), undefined)
    assert.equal(guard({ name: 'create_goal', arguments: { objective: 'x' }, agent }), undefined)
    assert.equal(guard({ name: 'read_file', arguments: { path: 'src/agent.md' }, agent }), undefined)
    assert.match(guard({ name: 'write', arguments: { file_path: 'junk.tmp' }, agent }), /工作区不是垃圾桶/)
    assert.match(guard({ name: 'write_file', arguments: { path: 'logs/run.txt' }, agent }), /工作区不是垃圾桶/)
    assert.match(guard({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Add File: scratch.bak\n+x\n*** End Patch' }, agent }), /工作区不是垃圾桶/)
    assert.match(guard({ name: 'write', arguments: { file_path: 'src/Thumbs.db' }, agent }), /工作区不是垃圾桶/)
    assert.match(guard({ name: 'mcp__fs__write_file', arguments: { filePath: 'tmp/cache.bin' }, agent }), /工作区不是垃圾桶/)
    assert.equal(guard({ name: 'write', arguments: { file_path: 'src/main.js' }, agent }), undefined)
    assert.equal(guard({ name: 'write', arguments: { file_path: 'src/model.obj' }, agent }), undefined)
    assert.equal(guard({ name: 'delete_file', arguments: { path: 'junk.tmp' }, agent }), undefined)
    assert.equal(guard({ name: 'write', arguments: { file_path: '../temp-outside/junk.tmp' }, agent }), undefined)

    const mutating = [
      ['write', { file_path: 'a.txt' }],
      ['ops_write_file', { path: 'a.txt' }],
      ['filesystem_write', { filePath: 'a.txt' }],
      ['mcp__fs__write_file', { path: 'a.txt' }],
      ['create_file', { path: 'a.txt' }],
      ['replace_in_file', { path: 'a.txt' }],
      ['delete_file', { path: 'old.txt' }],
      ['move_file', { source: 'a.txt', destination: 'b.txt' }],
      ['pwsh', { command: 'Set-Content -Path note.txt -Value hi' }],
      ['bash', { command: 'echo hi > note.txt' }],
      ['ops_bash', { command: 'rm -rf build' }],
      ['shell', { script: "sed -i 's/a/b/' file.txt" }],
      ['pwsh', { command: 'node -e "require(\'fs\').writeFileSync(\'x\',\'1\')"' }],
    ]
    for (const [name, args] of mutating) {
      await toolResult(h, agent, name, args)
      const now = new Date()
      fs.utimesSync(path.join(root, 'agent.md'), now, now)
      const denied = await preExecute(h, agent, 'edit', { file_path: 'next.txt' })
      assert.equal(denied.decision.kind, 'deny', `${name} 的 dirty 未生效`)
      assert.match(denied.decision.reason, /没有记账/, `${name} 提示应是自有 dirty`)
      // 只读工具在 dirty 下仍放行。
      assert.equal((await preExecute(h, agent, 'read', { file_path: 'next.txt' })).nextCount, 1)
      assert.equal((await preExecute(h, agent, 'pwsh', { command: 'Get-Content a.txt' })).nextCount, 1)
      assert.equal((await preExecute(h, agent, 'agent_md', { action: 'status' })).nextCount, 1)
      await tool.execute({ action: 'record', ...base, title: `清除 ${name}` }, { agent })
      assert.equal((await preExecute(h, agent, 'edit', { file_path: 'next.txt' })).nextCount, 1, `${name} record 后未放行`)
    }

    const harmless = [
      ['read_file', { path: 'a.txt' }],
      ['ops_read_file', { file_path: 'a.txt' }],
      ['glob', { pattern: '*.js' }],
      ['grep', { pattern: 'x' }],
      ['create_goal', { objective: 'x' }],
      ['team_task_create', { subject: 'x', description: 'y' }],
      ['update_goal', { goal_id: 'x' }],
      ['agent_md', { action: 'status' }],
      ['pwsh', { command: 'Get-Content a.txt' }],
      ['bash', { command: 'pytest -q' }],
    ]
    for (const [name, args] of harmless) {
      await toolResult(h, agent, name, args)
      assert.equal((await preExecute(h, agent, 'edit', { file_path: 'should-pass.txt' })).nextCount, 1, `${name} 被误判为写工具`)
    }
    await toolResult(h, agent, 'write', { file_path: 'failed.txt' }, true)
    assert.equal((await preExecute(h, agent, 'edit', { file_path: 'should-pass.txt' })).nextCount, 1)
  })

  await test('自有 dirty 收尾提醒、去重、清除与全局 mtime 回退', async () => {
    const root = fixture('turnstop')
    const h = createHarness(root)
    const agent = makeAgent(root)
    const tool = h.tools[0]
    await tool.execute({ action: 'bootstrap' }, { agent })
    await tool.execute({ action: 'record', ...base, title: '基线' }, { agent })
    const record = path.join(root, 'agent.md')

    write(path.join(root, 'changed.txt'), 'x')
    await toolResult(h, agent, 'write', { file_path: 'changed.txt' })
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(record, future, future)
    await turnStopping(h, agent, 1)
    assert.equal(agent._steered.length, 1)
    assert.match(agent._steered[0].content[0].text, /收尾前检查：你本轮还有未记录的文件改动/)
    assert.equal(agent._steered[0].source.kind, 'collab-notes:turn-stopping')
    assert.equal(agent._steered[0].source.reason, 'own')
    await turnStopping(h, agent, 1)
    assert.equal(agent._steered.length, 1)
    await tool.execute({ action: 'record', ...base, title: '清除 dirty' }, { agent })
    await turnStopping(h, agent, 2)
    assert.equal(agent._steered.length, 1)

    setPast(record, 5000)
    write(path.join(root, 'external.txt'), 'external')
    const denied = await preExecute(h, agent, 'write', { file_path: 'next.txt' })
    assert.equal(denied.decision.kind, 'deny')
    assert.match(denied.decision.reason, /记录滞后/)
    await turnStopping(h, agent, 3)
    assert.equal(agent._steered.length, 2)
    assert.match(agent._steered[1].content[0].text, /收尾前检查：工作区记录仍滞后/)
    assert.equal(agent._steered[1].source.reason, 'stale')

    const conflictRoot = fixture('conflict')
    const h2 = createHarness(conflictRoot)
    const agent2 = makeAgent(conflictRoot)
    write(path.join(conflictRoot, 'AGENTS.md'), '# old\n')
    write(path.join(conflictRoot, 'changed.txt'), 'x')
    assert.equal((await preExecute(h2, agent2, 'write', { file_path: 'agent.md' })).nextCount, 1)
    await turnStopping(h2, agent2, 1)
    assert.equal(agent2._steered.length, 0)
  })

  await test('工作区根：registry 优先于 .git 启发式', () => {
    const mono = fixture('mono')
    fs.mkdirSync(path.join(mono, '.git'))
    const app = path.join(mono, 'packages', 'app')
    const src = path.join(app, 'src')
    write(path.join(src, 'main.js'), 'export const x = 1\n')
    assert.equal(ws.findWorkspaceRoot(src), mono)
    assert.equal(ws.pickRegisteredRoot(src, [{ path: mono }, { path: app }]), app)
    assert.equal(ws.pickRegisteredRoot(src, [{ path: path.join(mono, 'missing') }]), undefined)
    const info = ws.describeWorkspace(src, { workspaceRoot: app })
    assert.equal(info.root, app)
    assert.equal(info.recordPath, path.join(app, 'agent.md'))
    const boot = ws.bootstrapWorkspace(src, { workspaceRoot: app })
    assert.equal(boot.created, true)
    assert.ok(fs.existsSync(path.join(app, 'agent.md')))
    assert.equal(fs.existsSync(path.join(mono, 'agent.md')), false)
  })

  await test('跨进程锁与原子替换：两进程并发追加不丢记录', async () => {
    const root = fixture('lock')
    ws.bootstrapWorkspace(root)
    const [a, b] = await Promise.all([runWorker('w0', root), runWorker('w1', root)])
    assert.equal(a, undefined)
    assert.equal(b, undefined)
    const content = fs.readFileSync(path.join(root, 'agent.md'), 'utf8')
    for (let i = 0; i < 6; i++) {
      assert.ok(content.includes(`### w0-${i} ·`), `缺 w0-${i}`)
      assert.ok(content.includes(`### w1-${i} ·`), `缺 w1-${i}`)
    }
    assert.equal((content.match(/### 交接摘要/g) ?? []).length, 1)
    assert.equal((content.match(/<!-- collab-notes:handoff:start -->/g) ?? []).length, 1)
    const leftovers = fs.readdirSync(root).filter(name => name.startsWith('.agent.md.'))
    assert.deepEqual(leftovers, [])
    assert.ok(ws.parseHandoff(content, '项目记录').includes('- 更新'))
  })

  await test('子项目分节：识别、独立摘要、范围滞后与入口', async () => {
    const root = fixture('subprojects')
    write(path.join(root, 'alpha', 'package.json'), '{"name":"alpha"}\n')
    write(path.join(root, 'beta', 'pyproject.toml'), '[project]\nname = "beta"\n')
    write(path.join(root, '01_交付', 'package.json'), '{"name":"not-a-subproject"}\n')
    write(path.join(root, 'notes', 'readme.txt'), 'n\n')
    fs.mkdirSync(path.join(root, 'gamma'), { recursive: true })
    ws.bootstrapWorkspace(root)
    const recordPath = path.join(root, 'agent.md')
    let content = fs.readFileSync(recordPath, 'utf8')
    assert.ok(content.includes('## 项目记录') && content.includes('## alpha') && content.includes('## beta'))
    assert.ok(!content.includes('## 01_交付') && !content.includes('## notes') && !content.includes('## gamma'))
    const infoRoot = ws.inspectWorkspace(root)
    assert.equal(infoRoot.type, 'single')
    assert.equal(infoRoot.subprojectMode, true)
    assert.deepEqual(infoRoot.subprojects, ['alpha', 'beta'])
    assert.equal(infoRoot.currentSubproject, null)
    assert.equal(ws.inspectWorkspace(path.join(root, 'alpha')).currentSubproject, 'alpha')
    assert.equal(ws.describeWorkspace(path.join(root, 'beta')).subprojectMode, true)

    ws.recordStep(path.join(root, 'alpha'), { ...base, title: 'alpha 步骤', next: 'alpha 下一步' }, fixedNow, { source: 'agent a1' })
    ws.recordStep(root, { ...base, title: 'beta 步骤', next: 'beta 下一步', experiment: 'beta' }, fixedNow, { source: 'agent b1' })
    content = fs.readFileSync(recordPath, 'utf8')
    assert.ok(ws.parseHandoff(content, 'alpha').includes('下一步与待办：alpha 下一步'))
    assert.ok(ws.parseHandoff(content, 'beta').includes('下一步与待办：beta 下一步'))
    assert.equal(ws.parseHandoff(content, '项目记录'), undefined)
    assert.throws(() => ws.recordStep(path.join(root, 'alpha'), { ...base, experiment: 'beta' }, fixedNow), /只能更新/)
    assert.throws(() => ws.recordStep(root, { ...base, experiment: 'nope' }, fixedNow), /未知子项目/)
    ws.recordStep(root, { ...base, title: '共享步骤', next: '共享下一步' }, fixedNow)
    content = fs.readFileSync(recordPath, 'utf8')
    assert.ok(ws.parseHandoff(content, '项目记录').includes('共享下一步'))
    assert.deepEqual(ws.readHandoffs(path.join(root, 'alpha')).entries.map(entry => entry.section), ['alpha'])
    assert.throws(() => ws.readHandoffs(path.join(root, 'alpha'), 'beta'), /只能读取/)
    assert.deepEqual(ws.readHandoffs(root, 'beta').entries.map(entry => entry.section), ['beta'])
    assert.deepEqual(ws.readHandoffs(root).entries.map(entry => entry.section), ['项目记录', 'alpha', 'beta'])

    const tempAlpha = ws.createWorkspaceTemp(path.join(root, 'alpha'))
    extraTempDirs.push(tempAlpha.dir)
    assert.equal(tempAlpha.experiment, 'alpha')
    assert.ok(tempAlpha.dir.endsWith('alpha'))
    const tempBeta = ws.createWorkspaceTemp(root, 'beta')
    extraTempDirs.push(tempBeta.dir)
    assert.ok(tempBeta.dir.endsWith('beta') && tempBeta.dir !== tempAlpha.dir)
    ws.cleanWorkspaceTemp(path.join(root, 'alpha'))
    assert.equal(fs.existsSync(tempAlpha.dir), false)
    assert.equal(fs.existsSync(tempBeta.dir), true)
    ws.cleanWorkspaceTemp(root, 'beta')

    assert.match(prompt.BASE_RULES, /单项目子项目模式/)
    assert.match(prompt.renderStatusReport(infoRoot), /子项目分节：## alpha、## beta/)

    const h = createHarness(root)
    const agent = makeAgent(root)
    const tool = h.tools[0]
    const hs = await tool.execute({ action: 'handoff' }, { agent })
    assert.match(hs.message, /### alpha[\s\S]*alpha 下一步/)
    assert.match(hs.message, /### beta/)
    const hsBeta = await tool.execute({ action: 'handoff', experiment: 'beta' }, { agent })
    assert.match(hsBeta.message, /### beta/)
    assert.ok(!hsBeta.message.includes('### alpha'))
    const st = await tool.execute({ action: 'status' }, { agent })
    assert.match(st.message, /子项目分节：## alpha、## beta/)
    assert.match(st.message, /当前子项目：未定位/)
    const tp = await tool.execute({ action: 'temp', experiment: 'beta' }, { agent })
    assert.match(tp.message, /子项目 beta/)
    assert.ok(fs.existsSync(tempBeta.dir))
    const tc = await tool.execute({ action: 'temp', cleanup: true, experiment: 'beta' }, { agent })
    assert.match(tc.message, /已清理隔离临时目录（子项目 beta）/)
    await assert.rejects(() => tool.execute({ action: 'temp', experiment: 'nope' }, { agent }), /未知子项目/)
  })

  await test('子项目模式：活跃范围滞后与卡口不互相阻塞', async () => {
    const root = fixture('subproject-gate')
    write(path.join(root, 'alpha', 'package.json'), '{"name":"alpha"}\n')
    write(path.join(root, 'beta', 'package.json'), '{"name":"beta"}\n')
    write(path.join(root, 'alpha', 'index.js'), 'export const a = 1\n')
    write(path.join(root, 'beta', 'index.js'), 'export const b = 1\n')
    ws.bootstrapWorkspace(root)
    const h = createHarness(root)
    const agent = makeAgent(root)
    const tool = h.tools[0]
    await tool.execute({ action: 'record', ...base, title: 'alpha 基线', experiment: 'alpha' }, { agent })
    const record = path.join(root, 'agent.md')
    const past = new Date(Date.now() - 10000)
    for (const file of ['alpha/package.json', 'alpha/index.js', 'beta/package.json', 'beta/index.js']) {
      fs.utimesSync(path.join(root, file), past, past)
    }
    write(path.join(root, 'beta', 'changed.txt'), 'x')
    const allowed = await preExecute(h, agent, 'write', { file_path: 'alpha/next.txt' })
    assert.equal(allowed.nextCount, 1)
    write(path.join(root, 'alpha', 'changed.txt'), 'x')
    const denied = await preExecute(h, agent, 'write', { file_path: 'alpha/next.txt' })
    assert.equal(denied.decision.kind, 'deny')
    assert.match(denied.decision.reason, /记录滞后/)
    assert.match(denied.decision.reason, /子项目：alpha/)
    const status = await tool.execute({ action: 'status' }, { agent })
    assert.match(status.message, /当前子项目：alpha/)
    assert.match(status.message, /滞后范围：子项目 alpha/)
    await tool.execute({ action: 'record', ...base, title: 'alpha 补记', experiment: 'alpha' }, { agent })
    assert.equal((await preExecute(h, agent, 'write', { file_path: 'alpha/next.txt' })).nextCount, 1)

    const hBeta = createHarness(path.join(root, 'beta'))
    const betaAgent = makeAgent(path.join(root, 'beta'))
    write(path.join(root, 'alpha', 'later.txt'), 'x')
    const later = new Date(Date.now() + 9000)
    fs.utimesSync(path.join(root, 'alpha', 'later.txt'), later, later)
    assert.equal((await preExecute(hBeta, betaAgent, 'write', { file_path: 'beta/x.txt' })).nextCount, 1)
    const betaStatus = await hBeta.tools[0].execute({ action: 'status' }, { agent: betaAgent })
    assert.match(betaStatus.message, /当前子项目：beta/)
    assert.match(betaStatus.message, /滞后范围：子项目 beta/)

    const fresh = makeAgent(root)
    await toolResult(h, fresh, 'write', { file_path: 'alpha/draft.txt' })
    const freshCheck = await preExecute(h, fresh, 'edit', { file_path: 'alpha/draft.txt' })
    assert.equal(freshCheck.decision.kind, 'deny')
    assert.match(freshCheck.decision.reason, /没有记账/)
    assert.match(freshCheck.decision.reason, /子项目：alpha/)
  })

  await test('失效子项目分节提示与 shell 箭头不再误判为写', async () => {
    const root = fixture('orphans')
    write(path.join(root, 'alpha', 'package.json'), '{"name":"alpha"}\n')
    write(path.join(root, 'beta', 'package.json'), '{"name":"beta"}\n')
    ws.bootstrapWorkspace(root)
    ws.recordStep(path.join(root, 'alpha'), { ...base, title: 'alpha 旧步骤' }, fixedNow, { source: 'agent a1' })
    ws.recordStep(root, { ...base, title: 'beta 步骤', experiment: 'beta' }, fixedNow)
    assert.deepEqual(ws.inspectWorkspace(root).orphanSections, [])
    fs.rmSync(path.join(root, 'alpha'), { recursive: true, force: true })
    const info = ws.inspectWorkspace(root)
    assert.deepEqual(info.subprojects, ['beta'])
    assert.deepEqual(info.orphanSections, ['alpha'])
    const lint = ws.lintWorkspace(info)
    assert.deepEqual(lint.orphanSections, ['alpha'])
    const report = prompt.renderLintReport(lint)
    assert.match(report, /已失效的旧分节：## alpha/)
    assert.match(report, /不会自动删除历史记录/)
    const status = prompt.renderStatusReport(info)
    assert.match(status, /子项目分节：## beta/)
    assert.doesNotMatch(status, /## alpha/)

    const multi = fixture('orphan-labs')
    fs.mkdirSync(path.join(multi, 'lab6'), { recursive: true })
    fs.mkdirSync(path.join(multi, 'lab7'), { recursive: true })
    ws.bootstrapWorkspace(multi)
    ws.recordStep(path.join(multi, 'lab6'), { ...base, title: 'lab6 旧步骤' }, fixedNow)
    fs.rmSync(path.join(multi, 'lab6'), { recursive: true, force: true })
    assert.deepEqual(ws.inspectWorkspace(multi).orphanSections, ['lab6'])

    const custom = fixture('orphan-custom')
    write(path.join(custom, 'agent.md'), '# 记录\n\n## 项目记录\n\n## 我的笔记\n- 手写内容\n')
    assert.deepEqual(ws.inspectWorkspace(custom).orphanSections, [])

    const h = createHarness(fixture('shell-arrow'))
    const agent = makeAgent(h.state.root)
    const tool = h.tools[0]
    await tool.execute({ action: 'bootstrap' }, { agent })
    await tool.execute({ action: 'record', ...base, title: '基线' }, { agent })
    const harmless = [
      ['pwsh', { command: `gh api repos/x/y --jq '.items[] | map(.name + " => " + .status)'` }],
      ['pwsh', { command: 'Write-Host "a -> b"' }],
      ['pwsh', { command: 'if ($a >= $b) { Write-Output ok }' }],
      ['bash', { command: 'echo hi 2>&1' }],
    ]
    for (const [name, args] of harmless) {
      await toolResult(h, agent, name, args)
      assert.equal((await preExecute(h, agent, 'edit', { file_path: 'next.txt' })).nextCount, 1, name + ' 的只读命令被误判为写')
    }
    const mutating = [
      ['bash', { command: 'echo hi 2> err.txt' }],
      ['pwsh', { command: 'Write-Output hi >> out.log' }],
      ['bash', { command: 'cmd &> all.txt' }],
    ]
    for (const [name, args] of mutating) {
      await toolResult(h, agent, name, args)
      const denied = await preExecute(h, agent, 'edit', { file_path: 'next.txt' })
      assert.equal(denied.decision.kind, 'deny', name + ' 的重定向未被识别为写')
      await tool.execute({ action: 'record', ...base, title: '清除 ' + name }, { agent })
    }
  })

  await test('活跃子项目持久化：重载后根目录会话仍按子项目范围检测', async () => {
    const root = fixture('persist-active')
    write(path.join(root, 'alpha', 'package.json'), '{"name":"alpha"}\n')
    write(path.join(root, 'beta', 'package.json'), '{"name":"beta"}\n')
    ws.bootstrapWorkspace(root)
    const sessionId = 'session-persist-0001'
    const h1 = createHarness(root)
    const a1 = makeAgent(root)
    a1.session.id = sessionId
    await h1.tools[0].execute({ action: 'record', ...base, title: 'alpha 基线', experiment: 'alpha' }, { agent: a1 })
    assert.ok(fs.existsSync(process.env.COLLAB_NOTES_ACTIVE_STATE))
    assert.ok(!fs.existsSync(path.join(root, 'active-state.jsonl')))

    const h2 = createHarness(root)
    const a2 = makeAgent(root)
    a2.session.id = sessionId
    write(path.join(root, 'beta', 'later.txt'), 'x')
    const future = new Date(Date.now() + 9000)
    fs.utimesSync(path.join(root, 'beta', 'later.txt'), future, future)
    assert.equal((await preExecute(h2, a2, 'write', { file_path: 'alpha/next.txt' })).nextCount, 1)
    const st = await h2.tools[0].execute({ action: 'status' }, { agent: a2 })
    assert.match(st.message, /当前子项目：alpha（活跃子项目）/)
    assert.match(st.message, /滞后范围：子项目 alpha/)
    assert.match(st.message, /### alpha/)
    await h2.tools[0].execute({ action: 'record', ...base, title: '共享步骤' }, { agent: a2 })
    const st2 = await h2.tools[0].execute({ action: 'status' }, { agent: a2 })
    assert.match(st2.message, /滞后范围：整个工作区/)
    assert.ok(!st2.message.includes('活跃子项目'))

    const other = createHarness(root)
    const otherAgent = makeAgent(root)
    const st3 = await other.tools[0].execute({ action: 'status' }, { agent: otherAgent })
    assert.match(st3.message, /滞后范围：整个工作区/)
  })

  await test('活跃子项目状态文件有界整理：压缩保留最新并清理过期', async () => {
    const root = fixture('compact-active')
    write(path.join(root, 'alpha', 'package.json'), '{"name":"alpha"}\n')
    write(path.join(root, 'beta', 'package.json'), '{"name":"beta"}\n')
    ws.bootstrapWorkspace(root)
    const stateFile = path.join(tempRoot, 'compact-state.jsonl')
    const prevState = process.env.COLLAB_NOTES_ACTIVE_STATE
    const prevMax = process.env.COLLAB_NOTES_ACTIVE_STATE_MAX
    process.env.COLLAB_NOTES_ACTIVE_STATE = stateFile
    process.env.COLLAB_NOTES_ACTIVE_STATE_MAX = '20'
    try {
      const h1 = createHarness(root)
      const a1 = makeAgent(root)
      a1.session.id = 'session-compact-1'
      await h1.tools[0].execute({ action: 'record', ...base, title: 'alpha 基线', experiment: 'alpha' }, { agent: a1 })
      const first = JSON.parse(fs.readFileSync(stateFile, 'utf8').trim().split('\n').pop())
      const rootKey = first.root
      const now = Date.now()
      const stale = now - 40 * 24 * 60 * 60 * 1000
      const rows = []
      for (let i = 0; i < 24; i += 1) {
        rows.push({ root: rootKey, session: 'session-compact-1', subproject: i % 2 === 0 ? 'alpha' : 'beta', at: now - (30 - i) * 1000 })
      }
      for (let i = 0; i < 4; i += 1) {
        rows.push({ root: rootKey, session: 'session-old-' + i, subproject: 'beta', at: stale - i * 1000 })
      }
      rows.push({ root: rootKey, session: 'session-compact-2', subproject: 'beta', at: now - 2000 })
      fs.writeFileSync(stateFile, rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')

      const h2 = createHarness(root)
      const a2 = makeAgent(root)
      a2.session.id = 'session-compact-1'
      await h2.tools[0].execute({ action: 'record', ...base, title: 'alpha 再次记录', experiment: 'alpha' }, { agent: a2 })
      const finalLines = fs.readFileSync(stateFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      assert.ok(finalLines.length <= 20, '状态文件超过上限未压缩')
      const keys = finalLines.map(entry => entry.root + '\u0000' + entry.session)
      assert.equal(new Set(keys).size, keys.length, '压缩后仍有重复的 root+session')
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000
      assert.ok(finalLines.every(entry => entry.at >= cutoff), '超过 30 天的旧条目未清理')
      const mine = finalLines.find(entry => entry.session === 'session-compact-1')
      assert.equal(mine.subproject, 'alpha')
      const other = finalLines.find(entry => entry.session === 'session-compact-2')
      assert.equal(other.subproject, 'beta')
      assert.deepEqual(fs.readdirSync(tempRoot).filter(name => name.startsWith('.compact-state.jsonl.')), [])
      assert.ok(!fs.existsSync(path.join(root, 'active-state.jsonl')))

      const h3 = createHarness(root)
      const a3 = makeAgent(root)
      a3.session.id = 'session-compact-1'
      const st = await h3.tools[0].execute({ action: 'status' }, { agent: a3 })
      assert.match(st.message, /当前子项目：alpha（活跃子项目）/)
      assert.match(st.message, /滞后范围：子项目 alpha/)
    } finally {
      if (prevState === undefined) delete process.env.COLLAB_NOTES_ACTIVE_STATE
      else process.env.COLLAB_NOTES_ACTIVE_STATE = prevState
      if (prevMax === undefined) delete process.env.COLLAB_NOTES_ACTIVE_STATE_MAX
      else process.env.COLLAB_NOTES_ACTIVE_STATE_MAX = prevMax
    }
  })

  await test('回归：规则/版本/record 校验与多实验基本行为', () => {
    assert.match(prompt.BASE_RULES, /handoff/)
    assert.match(prompt.BASE_RULES, /agent_md\(action: "temp"\)/)
    assert.match(prompt.BASE_RULES, /工作区不是垃圾桶/)
    assert.match(prompt.BASE_RULES, /自己的垃圾自己丢/)
    assert.equal(Object.prototype.hasOwnProperty.call(prompt, 'LANGUAGE_RULES'), false)
    assert.ok(!prompt.BASE_RULES.includes('最高优先级语言约束'))
    assert.ok(!prompt.BASE_RULES.includes('语言偏好（最高优先级）'))
    assert.ok(!prompt.BASE_RULES.includes('禁止英文思考'))
    const h = createHarness(fixture('no-language-section'))
    assert.equal(h.sections.some(section => section.name === 'collab-notes:language-preference'), false)
    const rulesSection = h.sections.find(section => section.name === 'collab-notes:agent-md-rules')
    assert.ok(rulesSection)
    const root = fixture('regression')
    ws.bootstrapWorkspace(root)
    const res = ws.recordStep(root, { ...base, status: '已完成' }, fixedNow)
    assert.equal(res.section, '项目记录')
    const content = fs.readFileSync(path.join(root, 'agent.md'), 'utf8')
    assert.ok(content.includes('- 状态：已完成'))
    assert.ok(content.includes('### 交接摘要'))
    const missingStage = { ...base }
    delete missingStage.stage
    assert.throws(() => ws.recordStep(root, missingStage, fixedNow), /缺少必填字段 stage/)
    assert.throws(() => ws.recordStep(root, { ...base, experiment: 'lab6' }, fixedNow), /单项目/)
    assert.ok(JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8')).version.startsWith('1.6.1'))
  })

  console.log(`\n全部通过：${passed} 项`)
} finally {
  delete process.env.COLLAB_NOTES_ACTIVE_STATE_MAX
  delete process.env.COLLAB_NOTES_ACTIVE_STATE
  for (const dir of extraTempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  try { fs.rmSync(path.join(os.tmpdir(), 'collab-notes'), { recursive: true, force: true }) } catch {}
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
