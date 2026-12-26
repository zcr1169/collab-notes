// 工作区识别、agent.md 冲突扫描与安全增量写入。
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const LAB_PATTERN = /^lab\d+$/i
export const STATUS_VALUES = ['进行中', '已完成', '失败/中断']
const RECORD_FILENAME = 'agent.md'
const FORBIDDEN_FILENAME = 'AGENTS.md'
const PROJECT_SECTION = '项目记录'
const MAX_SCAN_DEPTH = 8
const MAX_SCAN_FILES = 5000
const MAX_FIELD_LENGTH = 6000
const LOCK_TIMEOUT_MS = 4000
const LOCK_STALE_MS = 15000
const LOCK_RETRY_MS = 25
const TEMP_ARTIFACT_PATTERN = /(?:\.(?:tmp|temp|bak|orig|old|swp|swo|part|crdownload|dmp|log|pyc|pyo|class|o|pdb|ilk|idb|tsbuildinfo|eslintcache|stylelintcache)|~)$/i
const EXACT_JUNK_NAMES = new Set(['.ds_store', 'thumbs.db', 'ehthumbs.db', 'desktop.ini'])
const TEMP_DIR_PATTERN = /^(?:tmp|temp|logs?|cache|backups?)$/i
const PROJECT_STANDARD_DIRS = ['01_交付', '02_数据集', '03_工具', '04_实验记录', '05_参考资料', '06_归档', '99_临时', 'dface']
// 单项目工作区里，根目录直属的子目录只要含这些项目标记文件（或根 agent.md 已有同名 ## 分节），就按独立子项目分节记录。
const SUBPROJECT_MARKER_FILES = new Set([
  'package.json', 'pyproject.toml', 'cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'composer.json', 'gemfile', 'mix.exs', 'pubspec.yaml', 'makefile', 'cmakelists.txt',
])
const SUBPROJECT_MARKER_EXTENSIONS = ['.csproj', '.sln', '.fsproj', '.vbproj']

// 这些目录只保存依赖、构建产物或工具缓存，不参与冲突与滞后扫描。
const IGNORED_DIRS = new Set([
  '.git', '.svn', '.hg', 'node_modules', '.next', '.nuxt', '.cache', '.turbo',
  'dist', 'build', 'out', 'target', 'vendor', '.venv', 'venv', '__pycache__',
  '.idea', '.vscode', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'coverage',
  '.gradle', '.dart_tool',
])

const REQUIRED_FIELDS = [
  ['stage', '目标与阶段'],
  ['completed', '已完成事项'],
  ['decisions', '关键决策/结论/排错'],
  ['files', '新增或修改的文件、命令/接口'],
  ['next', '下一步与待办'],
  ['risks', '风险/阻塞/注意事项'],
]

function statOrUndefined(target) {
  try {
    return fs.statSync(target)
  } catch {
    return undefined
  }
}

export function isFile(target) {
  return statOrUndefined(target)?.isFile() === true
}

function isDirectory(target) {
  return statOrUndefined(target)?.isDirectory() === true
}

function normalizeForCompare(target) {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePath(left, right) {
  return normalizeForCompare(left) === normalizeForCompare(right)
}

function isInside(root, target) {
  const rel = path.relative(normalizeForCompare(root), normalizeForCompare(target))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function relativeDisplay(root, target) {
  return path.relative(root, target).split(path.sep).join('/')
}

function readDirectory(target) {
  try {
    return fs.readdirSync(target, { withFileTypes: true })
  } catch {
    return []
  }
}

/** 直接位于 root 下的 labN 目录，按数字排序。 */
export function listLabs(root) {
  return readDirectory(root)
    .filter(entry => entry.isDirectory() && LAB_PATTERN.test(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => {
      const a = Number(left.slice(3))
      const b = Number(right.slice(3))
      return a - b || left.localeCompare(right)
    })
}

function hasSubprojectMarker(dir) {
  for (const entry of readDirectory(dir)) {
    if (!entry.isFile()) continue
    const lower = entry.name.toLowerCase()
    if (SUBPROJECT_MARKER_FILES.has(lower)) return true
    if (SUBPROJECT_MARKER_EXTENSIONS.some(extension => lower.endsWith(extension))) return true
  }
  return false
}

/**
 * 单项目工作区内的独立子项目：根目录直属目录，排除 labN、忽略目录、标准结构目录和临时目录后，
 * 含项目标记文件（package.json 等）或根 agent.md 已有同名 ## 分节的，即视为一个子项目分节。
 */
export function listSubprojects(root, recordContent) {
  const sectionTitles = new Set(typeof recordContent === 'string' ? scanH2(recordContent).map(heading => heading.title) : [])
  return readDirectory(root)
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
    .map(entry => entry.name)
    .filter(name => {
      if (LAB_PATTERN.test(name)) return false
      if (IGNORED_DIRS.has(name.toLowerCase())) return false
      if (PROJECT_STANDARD_DIRS.includes(name)) return false
      if (TEMP_DIR_PATTERN.test(name)) return false
      if (sectionTitles.has(name)) return true
      return hasSubprojectMarker(path.join(root, name))
    })
    .sort((left, right) => left.localeCompare(right))
}

/** 目标路径落在哪个已识别的子项目目录内；只认相对工作区根的第一段目录名。 */
export function subprojectForPath(info, absoluteTarget) {
  const subprojects = info.subprojects ?? []
  if (subprojects.length === 0) return undefined
  const rel = relativeWithin(info.root, path.resolve(absoluteTarget))
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined
  const first = rel.split(path.sep)[0]
  return subprojects.find(name => name.toLowerCase() === first.toLowerCase())
}

function hasRecordMarker(dir) {
  return readDirectory(dir).some(entry =>
    entry.isFile() && (entry.name === RECORD_FILENAME || entry.name.toLowerCase() === FORBIDDEN_FILENAME.toLowerCase()))
}

function isAncestorOrSelf(ancestor, descendant) {
  const rel = path.relative(normalizeForCompare(ancestor), normalizeForCompare(descendant))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/** 沿路径向上时可用作项目根的 .git；跳过用户主目录及其上级，防止 dotfiles 仓库吞掉临时或独立目录。 */
function hasUsableGitMarker(dir) {
  if (statOrUndefined(path.join(dir, '.git')) === undefined) return false
  const home = path.resolve(os.homedir())
  return !isAncestorOrSelf(dir, home)
}

/**
 * 从会话目录向上寻找工作区根。
 * - 起始目录有根记录/AGENTS.md、.git 或 labN 子目录时，起始目录就是根。
 * - 否则向上找最近的记录标记、可用的 .git，或当前路径所在的 labN 目录的父目录（即使只有一个 lab）。
 * - 向上寻找跳过用户主目录及其上级的 .git，避免主目录的 dotfiles 仓库或临时目录误认根；
 *   即使父目录只有单一的 labN，位于该 labN 内即判定父目录为多实验工作区根。
 * - 找不到任何标记时，会话目录就是工作区根。
 */
export function findWorkspaceRoot(startDir) {
  const start = path.resolve(startDir)
  if (hasRecordMarker(start) || listLabs(start).length > 0 || statOrUndefined(path.join(start, '.git')) !== undefined) {
    return start
  }
  let current = start
  for (;;) {
    const parent = path.dirname(current)
    if (parent === current) return start
    const childName = path.basename(current)
    if (LAB_PATTERN.test(childName) && isDirectory(current) && listLabs(parent).includes(childName)) {
      return parent
    }
    if (hasRecordMarker(parent)) return parent
    if (hasUsableGitMarker(parent)) return parent
    current = parent
  }
}

function realpathOrUndefined(target) {
  try {
    return fs.realpathSync.native(target)
  } catch {
    return undefined
  }
}

/**
 * 从 DSH 已登记工作区中选出最具体的根（cwd 必须在该工作区内，取路径最长者）。
 * 同步路径比较，同时兼容真实路径不同的符号链接写法；不存在的目录跳过。
 */
export function pickRegisteredRoot(cwd, workspaces) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  if (workspaces === null || workspaces === undefined || typeof workspaces[Symbol.iterator] !== 'function') {
    return undefined
  }
  const resolvedCwd = path.resolve(cwd)
  const realCwd = realpathOrUndefined(resolvedCwd)
  let best
  for (const item of workspaces) {
    const candidate = typeof item === 'string' ? item : item?.path
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    const root = path.resolve(candidate)
    if (!isDirectory(root)) continue
    const realRoot = realpathOrUndefined(root)
    const contains = isAncestorOrSelf(root, resolvedCwd)
      || (realRoot !== undefined && realCwd !== undefined && isAncestorOrSelf(realRoot, realCwd))
    if (!contains) continue
    const length = normalizeForCompare(root).length
    if (best === undefined || length > best.length) best = { root, length }
  }
  return best?.root
}

function usableRootHint(resolvedCwd, hint) {
  if (typeof hint !== 'string' || hint.trim() === '') return undefined
  const root = path.resolve(hint)
  if (!isDirectory(root)) return undefined
  if (isAncestorOrSelf(root, resolvedCwd)) return root
  const realRoot = realpathOrUndefined(root)
  const realCwd = realpathOrUndefined(resolvedCwd)
  if (realRoot !== undefined && realCwd !== undefined && isAncestorOrSelf(realRoot, realCwd)) return root
  return undefined
}

/** 优先使用 DSH 已登记的工作区根；没有可用提示时才回退到路径启发式。 */
export function resolveWorkspaceRoot(cwd, options = {}) {
  const resolvedCwd = path.resolve(cwd)
  return usableRootHint(resolvedCwd, options?.workspaceRoot) ?? findWorkspaceRoot(resolvedCwd)
}

function relativeWithin(root, target) {
  let rel = path.relative(root, target)
  if (rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) return rel
  const realRoot = realpathOrUndefined(root)
  const realTarget = realpathOrUndefined(target)
  if (realRoot !== undefined && realTarget !== undefined) rel = path.relative(realRoot, realTarget)
  return rel
}

/** 识别工作区类型、根目录、实验分节与当前实验。 */
export function describeWorkspace(cwd, options = {}) {
  const resolvedCwd = path.resolve(cwd)
  const root = resolveWorkspaceRoot(resolvedCwd, options)
  const labs = listLabs(root)
  const type = labs.length > 0 ? 'multi' : 'single'
  const recordPath = path.join(root, RECORD_FILENAME)
  let currentExperiment = null
  let currentSubproject = null
  let subprojects = []
  if (type === 'multi') {
    const rel = relativeWithin(root, resolvedCwd)
    if (rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const first = rel.split(path.sep)[0]
      const found = labs.find(lab => lab.toLowerCase() === first.toLowerCase())
      if (found !== undefined) currentExperiment = found
    }
  } else {
    let recordContent
    if (isFile(recordPath)) {
      try { recordContent = fs.readFileSync(recordPath, 'utf8') } catch { recordContent = undefined }
    }
    subprojects = listSubprojects(root, recordContent)
    const rel = relativeWithin(root, resolvedCwd)
    if (rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const first = rel.split(path.sep)[0]
      const found = subprojects.find(name => name.toLowerCase() === first.toLowerCase())
      if (found !== undefined) currentSubproject = found
    }
  }
  return {
    cwd: resolvedCwd,
    root,
    type,
    labs,
    currentExperiment,
    subprojects,
    currentSubproject,
    subprojectMode: type === 'single' && subprojects.length > 0,
    recordPath,
  }
}

/** 有界遍历工作区文件（跳过依赖、构建缓存与符号链接）。 */
function walkWorkspace(root, onFile) {
  let filesSeen = 0
  let filesTruncated = false
  let depthTruncated = false
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()
    const entries = readDirectory(dir).sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (filesSeen >= MAX_SCAN_FILES) {
        filesTruncated = true
        break
      }
      const absolute = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue
        if (depth < MAX_SCAN_DEPTH) stack.push({ dir: absolute, depth: depth + 1 })
        else depthTruncated = true
        continue
      }
      if (!entry.isFile()) continue
      filesSeen += 1
      onFile(absolute)
    }
    if (filesTruncated) break
  }
  return { truncated: filesTruncated || depthTruncated, filesSeen }
}

/** 扫描工作区内所有 AGENTS.md、agent.md，并区分根记录与违规的嵌套副本。 */
export function scanWorkspace(info) {
  const agentsFiles = []
  const agentFiles = []
  const { truncated } = walkWorkspace(info.root, (absolute) => {
    const lower = path.basename(absolute).toLowerCase()
    if (lower === 'agents.md') agentsFiles.push(absolute)
    if (lower === 'agent.md') agentFiles.push(absolute)
  })
  agentsFiles.sort()
  agentFiles.sort()
  const nestedAgentFiles = agentFiles.filter(file => !samePath(file, info.recordPath))
  return { agentsFiles, nestedAgentFiles, agentFiles, scanTruncated: truncated }
}

/**
 * 解析滞后检测范围：仅单项目子项目模式生效。
 * - 子项目名：只看该子项目目录内的文件；
 * - null：显式全局范围；
 * - undefined / 空串 / 未知值：cwd 在子项目内用当前子项目，否则全局。
 */
function resolveStaleScope(info, requested) {
  if (info.type !== 'single' || info.subprojectMode !== true) return null
  if (requested === null) return null
  if (typeof requested === 'string' && requested.trim() !== '') {
    const wanted = requested.trim().toLowerCase()
    const matched = info.subprojects.find(name => name.toLowerCase() === wanted)
    if (matched !== undefined) return matched
  }
  return info.currentSubproject
}

function withinStaleScope(info, absolute, scope) {
  if (scope === null || scope === undefined) return true
  return relativeDisplay(info.root, absolute).startsWith(`${scope}/`)
}

function findFilesNewerThan(info, thresholdMs, scope = info.staleScope ?? null) {
  const newer = []
  walkWorkspace(info.root, (absolute) => {
    if (samePath(absolute, info.recordPath)) return
    if (path.basename(absolute).toLowerCase() === 'agents.md') return
    if (!withinStaleScope(info, absolute, scope)) return
    const stat = statOrUndefined(absolute)
    if (stat === undefined) return
    if (stat.mtimeMs > thresholdMs) newer.push({ path: relativeDisplay(info.root, absolute), mtimeMs: stat.mtimeMs })
  })
  newer.sort((left, right) => right.mtimeMs - left.mtimeMs || left.path.localeCompare(right.path))
  return { count: newer.length, files: newer.slice(0, 3) }
}

/** 找出比根 agent.md 更新的工作区文件（有界启发式，用于滞后提醒）；子项目模式按 scope 过滤。 */
export function findStaleFiles(info, scope = info.staleScope ?? null) {
  if (!isFile(info.recordPath)) return { count: 0, files: [] }
  const recordMtime = statOrUndefined(info.recordPath)?.mtimeMs
  if (recordMtime === undefined) return { count: 0, files: [] }
  return findFilesNewerThan(info, recordMtime, scope)
}

/**
 * 记录欠账：
 * - 有根记录：存在比 agent.md 更新的工作区文件时返回 stale；
 * - 无根记录：先不拦冲突迁移，否则如果本次会话创建后已有工作区改动，返回 missing。
 * 返回 null 表示当前没有需要强制补记的内容。
 */
export function recordDebt(info, sessionCreatedAt) {
  // 冲突迁移优先：此时写根 agent.md 或编辑现有根记录是解决冲突所必需的，卡口不能把它锁死。
  if (info.agentsFiles.length > 0 || info.nestedAgentFiles.length > 0) return null
  if (info.recordExists) {
    if (info.stale.count === 0) return null
    return { kind: 'stale', count: info.stale.count, files: info.stale.files }
  }
  if (typeof sessionCreatedAt !== 'number' || !Number.isFinite(sessionCreatedAt)) return null
  const recent = findFilesNewerThan(info, sessionCreatedAt)
  if (recent.count === 0) return null
  return { kind: 'missing', count: recent.count, files: recent.files }
}

/** 一次有界遍历同时收集冲突、滞后文件与可疑临时产物，避免每步扫两遍。 */
export function inspectWorkspace(cwd, options = {}) {
  const info = describeWorkspace(cwd, options)
  const staleScope = resolveStaleScope(info, options.scope)
  const recordExists = isFile(info.recordPath)
  const recordMtime = recordExists ? statOrUndefined(info.recordPath)?.mtimeMs : undefined
  const agentsFiles = []
  const agentFiles = []
  const newer = []
  const tempArtifacts = []
  let tempArtifactCount = 0
  const { truncated } = walkWorkspace(info.root, (absolute) => {
    const baseName = path.basename(absolute)
    const lower = baseName.toLowerCase()
    if (lower === 'agents.md') agentsFiles.push(absolute)
    if (lower === 'agent.md') agentFiles.push(absolute)
    if (TEMP_ARTIFACT_PATTERN.test(baseName) || EXACT_JUNK_NAMES.has(lower)) {
      tempArtifactCount += 1
      if (tempArtifacts.length < 20) tempArtifacts.push(relativeDisplay(info.root, absolute))
    }
    if (recordExists && recordMtime !== undefined && !samePath(absolute, info.recordPath) && lower !== 'agents.md') {
      if (withinStaleScope(info, absolute, staleScope)) {
        const stat = statOrUndefined(absolute)
        if (stat !== undefined && stat.mtimeMs > recordMtime) {
          newer.push({ path: relativeDisplay(info.root, absolute), mtimeMs: stat.mtimeMs })
        }
      }
    }
  })
  agentsFiles.sort()
  agentFiles.sort()
  tempArtifacts.sort()
  newer.sort((left, right) => right.mtimeMs - left.mtimeMs || left.path.localeCompare(right.path))
  // 已失效的旧分节：根记录里带插件交接摘要标记、但标题既非「项目记录」也不属于现有 lab/子项目目录的 ## 分节。
  // 典型场景：子项目或实验目录被删除后，历史分节仍留在根 agent.md 中；这里只提示，不自动删除历史。
  const orphanSections = []
  if (recordExists) {
    try {
      const content = fs.readFileSync(info.recordPath, 'utf8')
      const knownSections = new Set([PROJECT_SECTION, ...(info.type === 'multi' ? info.labs : info.subprojects)])
      const headings = scanH2(content)
      for (let index = 0; index < headings.length; index += 1) {
        const title = headings[index].title
        if (knownSections.has(title)) continue
        const end = index + 1 < headings.length ? headings[index + 1].start : content.length
        const body = content.slice(headings[index].end, end)
        if (body.includes(HANDOFF_START) || body.includes('- 记录来源：')) orphanSections.push(title)
      }
    } catch {
      // 读取根记录失败不影响巡检；失效分节只是提示。
    }
  }
  return {
    ...info,
    staleScope,
    recordExists,
    agentsFiles,
    nestedAgentFiles: agentFiles.filter(file => !samePath(file, info.recordPath)),
    scanTruncated: truncated,
    stale: recordExists ? { count: newer.length, files: newer.slice(0, 3) } : { count: 0, files: [] },
    tempArtifacts,
    tempArtifactCount,
    orphanSections,
  }
}

/** 只读整洁检查：可疑临时产物、工作区内的 tmp/logs 目录、标准目录缺项与空实验目录。 */
export function lintWorkspace(info) {
  const tempArtifacts = info.tempArtifacts ?? []
  const tempArtifactCount = info.tempArtifactCount ?? tempArtifacts.length
  const tempDirs = []
  for (const entry of readDirectory(info.root)) {
    if (!entry.isDirectory()) continue
    if (entry.name === '99_临时') continue
    if (TEMP_DIR_PATTERN.test(entry.name)) tempDirs.push(`${entry.name}/`)
    if (info.type === 'multi' && LAB_PATTERN.test(entry.name)) {
      for (const child of readDirectory(path.join(info.root, entry.name))) {
        if (child.isDirectory() && TEMP_DIR_PATTERN.test(child.name)) tempDirs.push(`${entry.name}/${child.name}/`)
      }
    }
    if (info.subprojectMode === true && info.subprojects.includes(entry.name)) {
      for (const child of readDirectory(path.join(info.root, entry.name))) {
        if (child.isDirectory() && TEMP_DIR_PATTERN.test(child.name)) tempDirs.push(`${entry.name}/${child.name}/`)
      }
    }
  }
  const standardPresent = info.type === 'single'
    ? PROJECT_STANDARD_DIRS.filter(name => isDirectory(path.join(info.root, name)))
    : []
  const structureAdopted = info.type === 'single' && standardPresent.length > 0
  const missingStandardDirs = structureAdopted
    ? PROJECT_STANDARD_DIRS.filter(name => !standardPresent.includes(name))
    : []
  const emptyLabs = info.type === 'multi'
    ? info.labs.filter(lab => readDirectory(path.join(info.root, lab)).length === 0)
    : []
  return {
    tempArtifacts,
    tempArtifactCount,
    tempDirs: [...new Set(tempDirs)].sort(),
    structureAdopted,
    missingStandardDirs,
    emptyLabs,
    orphanSections: info.orphanSections ?? [],
  }
}

function conflictPaths(info) {
  return [...new Set([...info.agentsFiles, ...info.nestedAgentFiles])]
}

function conflictError(info, paths) {
  const listed = paths.map(file => relativeDisplay(info.root, file)).join('、')
  const intro = `发现违规记录文件：${listed}。工作区只允许根目录唯一的 agent.md，禁止 AGENTS.md 与子目录 agent.md。`
  if (info.recordExists) {
    return new Error(
      `${intro}请先读取这些文件，把有效内容合入 ${info.recordPath} 的对应位置，确认无遗漏后删除违规文件，再调用 agent_md record；不得并存。`,
    )
  }
  return new Error(
    `${intro}当前还没有根 agent.md：请先读取违规文件，用普通文件写工具创建根目录 ${info.recordPath}（守卫允许写根 agent.md），`
    + '把有效内容与骨架合并进去，再删除违规文件；完成后调用 agent_md status 确认冲突清零，再用 record 记录'
    + '（缺少的对应分节会自动追加）。bootstrap 在冲突存在时会拒绝，避免覆盖或误删内容。',
  )
}

function skeleton(info) {
  if (info.type === 'multi') {
    const sections = info.labs.map(lab => `## ${lab}`).join('\n\n')
    return [
      '# 多实验工作区协作记录',
      '',
      '> 由工作区协作插件维护：每完成一个可识别步骤，只在当前实验的 `## <实验名>` 分节增量追加记录；严禁跨实验混写或复制；内容简洁、结构化、不含敏感信息。',
      '',
      sections,
      '',
    ].join('\n')
  }
  if (info.subprojectMode === true) {
    const subsections = info.subprojects.map(name => `## ${name}`).join('\n\n')
    return [
      '# 项目协作记录',
      '',
      '> 由工作区协作插件维护：这是单项目工作区，按根目录下的独立子项目分节（`## <子项目目录名>`）维护记录；每个子项目只写自己的分节，互不混写；根级/跨项目事项写在「项目记录」共享分节。内容简洁、结构化、不含敏感信息。',
      '',
      `## ${PROJECT_SECTION}`,
      '',
      subsections,
      '',
    ].join('\n')
  }
  return [
    '# 项目协作记录',
    '',
    '> 由工作区协作插件维护：每完成一个可识别步骤，在「项目记录」分节增量追加记录；内容简洁、结构化、不含敏感信息。',
    '',
    `## ${PROJECT_SECTION}`,
    '',
  ].join('\n')
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* 退化等待 */ }
  }
}

function lockPathFor(root) {
  let canonical = path.resolve(root)
  try {
    canonical = fs.realpathSync.native(canonical)
  } catch {
    // 路径不可实时沿用 resolve 结果。
  }
  const key = createHash('sha256').update(normalizeForCompare(canonical)).digest('hex').slice(0, 24)
  return path.join(os.tmpdir(), `collab-notes-${key}.lock`)
}

/** 按工作区串行化读改写；同一机器多个 DSH 进程共享系统临时目录里的锁文件。 */
function withWorkspaceLock(root, fn) {
  const lockPath = lockPathFor(root)
  const startedAt = Date.now()
  let fd
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx')
      try {
        fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8')
      } catch (error) {
        try { fs.closeSync(fd) } catch {}
        try { fs.unlinkSync(lockPath) } catch {}
        throw error
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const stat = fs.statSync(lockPath)
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() - startedAt > LOCK_TIMEOUT_MS) {
        throw new Error(`等待工作区写入锁超时（${LOCK_TIMEOUT_MS}ms）：${lockPath}。请稍后重试；若确认是崩溃遗留锁，可在锁文件过期后重试。`)
      }
      sleepSync(LOCK_RETRY_MS)
    }
  }
  try {
    return fn()
  } finally {
    try { fs.closeSync(fd) } catch {}
    try { fs.unlinkSync(lockPath) } catch {}
  }
}

/** 同目录临时文件 + rename 原子替换；临时名不残留，崩溃时由下次写入覆盖清理。 */
function writeTextAtomic(target, content) {
  const dir = path.dirname(target)
  const base = path.basename(target)
  const temp = path.join(dir, `.${base}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  let fd
  try {
    fd = fs.openSync(temp, 'wx')
    fs.writeFileSync(fd, content, 'utf8')
    try { fs.fsyncSync(fd) } catch { /* 某些文件系统不支持 fsync，继续 rename */ }
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, target)
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.unlinkSync(temp) } catch {}
  }
}

/** 首次建立根目录唯一 agent.md；存在冲突时拒绝悄悄覆盖或删除。 */
export function bootstrapWorkspace(cwd, options = {}) {
  const root = resolveWorkspaceRoot(path.resolve(cwd), options)
  return withWorkspaceLock(root, () => {
    const info = inspectWorkspace(cwd, options)
    const conflicts = conflictPaths(info)
    if (conflicts.length > 0) throw conflictError(info, conflicts)
    if (info.recordExists) {
      return { created: false, info }
    }
    writeTextAtomic(info.recordPath, skeleton(info))
    return { created: true, info: inspectWorkspace(cwd, options) }
  })
}

function normalizeMultiline(value) {
  return value.replace(/\r\n?/g, '\n').trim()
}

function formatLocalTime(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const HANDOFF_TITLE = '交接摘要'
const HANDOFF_START = '<!-- collab-notes:handoff:start -->'
const HANDOFF_END = '<!-- collab-notes:handoff:end -->'
const HANDOFF_MARKER_RE = /<!-- collab-notes:handoff:start -->\r?\n[\s\S]*?\r?\n<!-- collab-notes:handoff:end -->/

function formatFieldValue(raw) {
  return normalizeMultiline(raw).split('\n')
    .map((line, index) => index === 0 ? line : `    ${line}`)
    .join('\n')
}

function normalizeRecordTitle(title) {
  return normalizeMultiline(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || '步骤记录'
}

function normalizeSource(source) {
  if (typeof source !== 'string') return undefined
  const normalized = source.replace(/\s+/g, ' ').trim().slice(0, 200)
  return normalized === '' ? undefined : normalized
}

function renderHandoffBody(input, now, source) {
  return [
    `- 更新时间：${formatLocalTime(now)}`,
    `- 来源：${source ?? '未标注'}`,
    `- 步骤状态：${input.status}`,
    `- 目标与阶段：${formatFieldValue(input.stage)}`,
    `- 最近完成：${formatFieldValue(input.completed)}`,
    `- 关键决策/结论：${formatFieldValue(input.decisions)}`,
    `- 下一步与待办：${formatFieldValue(input.next)}`,
    `- 风险/阻塞/注意事项：${formatFieldValue(input.risks)}`,
  ].join('\n')
}

function renderRecord(input, now, source) {
  const title = normalizeRecordTitle(input.title)
  const lines = [
    `### ${title} · ${formatLocalTime(now)}`,
    `- 状态：${input.status}`,
  ]
  if (source !== undefined) lines.push(`- 记录来源：${source}`)
  for (const [key, label] of REQUIRED_FIELDS) {
    lines.push(`- ${label}：${formatFieldValue(input[key])}`)
  }
  return lines.join('\n')
}

/** 解析二级标题行，忽略围栏代码块里的伪标题。 */
export function scanH2(text) {
  const headings = []
  let fence = null
  let start = 0
  while (start < text.length) {
    let end = text.indexOf('\n', start)
    if (end === -1) end = text.length
    else end += 1
    const raw = text.slice(start, end)
    const line = raw.replace(/\r?\n$/, '')
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (fenceMatch !== null) {
      const char = fenceMatch[1][0]
      const length = fenceMatch[1].length
      if (fence === null) {
        fence = { char, length }
      } else if (fence.char === char && length >= fence.length && fenceMatch[2].trim() === '') {
        fence = null
      }
      start = end
      continue
    }
    if (fence === null) {
      const match = line.match(/^##(?!#)\s+(.+?)\s*$/)
      if (match !== null) {
        const title = match[1].replace(/\s+#+\s*$/, '').trim()
        headings.push({ title, start, end })
      }
    }
    start = end
  }
  return headings
}

function sectionBounds(content, sectionName) {
  const headings = scanH2(content)
  const index = headings.findIndex(heading => heading.title === sectionName)
  if (index === -1) return undefined
  return {
    headingEnd: headings[index].end,
    end: index + 1 < headings.length ? headings[index + 1].start : content.length,
  }
}

function ensureSection(content, sectionName) {
  if (sectionBounds(content, sectionName) !== undefined) return content
  const base = content.replace(/\s+$/, '')
  return `${base.length > 0 ? `${base}\n\n` : ''}## ${sectionName}\n`
}

function upsertHandoff(content, sectionName, handoffBody) {
  const bounds = sectionBounds(content, sectionName)
  if (bounds === undefined) return content
  const before = content.slice(0, bounds.headingEnd)
  const after = content.slice(bounds.end)
  let section = content.slice(bounds.headingEnd, bounds.end)
  const markedBlock = `${HANDOFF_START}\n${handoffBody}\n${HANDOFF_END}`
  if (HANDOFF_MARKER_RE.test(section)) {
    section = section.replace(HANDOFF_MARKER_RE, () => markedBlock)
  } else {
    const rest = section.replace(/^\r?\n+/, '').replace(/\s+$/, '')
    section = `\n### ${HANDOFF_TITLE}\n${markedBlock}\n`
    if (rest.length > 0) section += `\n${rest}\n`
    if (after.length > 0) section += '\n'
  }
  return `${before}${section}${after}`
}

function appendRecord(content, sectionName, block) {
  const headings = scanH2(content)
  const index = headings.findIndex(heading => heading.title === sectionName)
  if (index === -1) {
    const base = content.replace(/\s+$/, '')
    return `${base.length > 0 ? `${base}\n\n` : ''}## ${sectionName}\n\n${block}\n`
  }
  const sectionEnd = index + 1 < headings.length ? headings[index + 1].start : content.length
  const head = content.slice(0, sectionEnd).replace(/\s+$/, '')
  const tail = content.slice(sectionEnd)
  return `${head}\n\n${block}\n${tail.length > 0 ? `\n${tail}` : ''}`
}

function selectExperiment(info, requested) {
  const wanted = typeof requested === 'string' ? requested.trim() : ''
  if (info.type === 'multi') {
    if (info.currentExperiment !== null) {
      if (wanted !== '' && wanted.toLowerCase() !== info.currentExperiment.toLowerCase()) {
        throw new Error(`当前会话位于实验 ${info.currentExperiment}，按规则只能更新 ## ${info.currentExperiment} 分节，拒绝写入 ## ${wanted}。`)
      }
      return info.currentExperiment
    }
    if (wanted === '') {
      throw new Error(`多实验工作区当前不在某个实验目录内；record 必须提供 experiment（可选：${info.labs.join('、')}），一次只更新一个分节。`)
    }
    const matched = info.labs.find(lab => lab.toLowerCase() === wanted.toLowerCase())
    if (matched === undefined) {
      throw new Error(`未知实验 ${wanted}；现有实验分节：${info.labs.join('、')}。`)
    }
    return matched
  }
  if (info.subprojectMode !== true) {
    if (wanted !== '') {
      throw new Error(`单项目工作区只维护根目录的 ${info.recordPath}，不要指定 experiment。`)
    }
    return null
  }
  if (info.currentSubproject !== null) {
    if (wanted !== '' && wanted.toLowerCase() !== info.currentSubproject.toLowerCase()) {
      throw new Error(`当前会话位于子项目 ${info.currentSubproject}，按规则只能更新 ## ${info.currentSubproject} 分节，拒绝写入 ## ${wanted}。`)
    }
    return info.currentSubproject
  }
  if (wanted === '') return null
  const matched = info.subprojects.find(name => name.toLowerCase() === wanted.toLowerCase())
  if (matched === undefined) {
    throw new Error(`未知子项目 ${wanted}；现有子项目分节：${info.subprojects.join('、')}。`)
  }
  return matched
}

/** 读取一个二级分节里由插件维护的交接摘要正文（不含标记行）。 */
export function parseHandoff(content, sectionName) {
  const bounds = sectionBounds(content, sectionName)
  if (bounds === undefined) return undefined
  const section = content.slice(bounds.headingEnd, bounds.end)
  const match = section.match(/<!-- collab-notes:handoff:start -->\r?\n([\s\S]*?)\r?\n<!-- collab-notes:handoff:end -->/)
  return match === null ? undefined : match[1].trim()
}

/**
 * 只读读取交接摘要。
 * 单项目读「项目记录」；多实验在实验目录内只读当前实验，在根目录可指定 experiment 或读取全部分节。
 */
export function readHandoffs(cwd, requestedExperiment, options = {}) {
  const info = options.info ?? inspectWorkspace(cwd, options)
  if (!info.recordExists) return { info, entries: [] }
  const content = fs.readFileSync(info.recordPath, 'utf8')
  const wanted = typeof requestedExperiment === 'string' ? requestedExperiment.trim() : ''
  if (info.type === 'single') {
    if (info.subprojectMode !== true) {
      if (wanted !== '') throw new Error(`单项目工作区只维护根目录的 ${info.recordPath}，不要指定 experiment。`)
      return { info, entries: [{ section: PROJECT_SECTION, summary: parseHandoff(content, PROJECT_SECTION) }] }
    }
    if (info.currentSubproject !== null) {
      if (wanted !== '' && wanted.toLowerCase() !== info.currentSubproject.toLowerCase()) {
        throw new Error(`当前会话位于子项目 ${info.currentSubproject}，只能读取 ## ${info.currentSubproject} 分节的交接摘要。`)
      }
      return { info, entries: [{ section: info.currentSubproject, summary: parseHandoff(content, info.currentSubproject) }] }
    }
    let sections
    if (wanted !== '') {
      const matched = info.subprojects.find(name => name.toLowerCase() === wanted.toLowerCase())
      if (matched === undefined) throw new Error(`未知子项目 ${wanted}；现有子项目：${info.subprojects.join('、')}。`)
      sections = [matched]
    } else {
      const headings = scanH2(content).map(heading => heading.title)
      sections = [...(headings.includes(PROJECT_SECTION) ? [PROJECT_SECTION] : []), ...info.subprojects]
    }
    return {
      info,
      entries: sections.map(section => ({ section, summary: parseHandoff(content, section) })),
    }
  }
  let sections
  if (info.currentExperiment !== null) {
    if (wanted !== '' && wanted.toLowerCase() !== info.currentExperiment.toLowerCase()) {
      throw new Error(`当前会话位于实验 ${info.currentExperiment}，只能读取 ## ${info.currentExperiment} 分节的交接摘要。`)
    }
    sections = [info.currentExperiment]
  } else if (wanted !== '') {
    const matched = info.labs.find(lab => lab.toLowerCase() === wanted.toLowerCase())
    if (matched === undefined) throw new Error(`未知实验 ${wanted}；现有实验：${info.labs.join('、')}。`)
    sections = [matched]
  } else {
    sections = [...info.labs]
  }
  return {
    info,
    entries: sections.map(section => ({ section, summary: parseHandoff(content, section) })),
  }
}

function workspaceTempBase() {
  return path.join(os.tmpdir(), 'collab-notes')
}

function selectTempExperiment(info, requested) {
  const wanted = typeof requested === 'string' ? requested.trim() : ''
  if (info.type === 'multi') {
    if (info.currentExperiment !== null) {
      if (wanted !== '' && wanted.toLowerCase() !== info.currentExperiment.toLowerCase()) {
        throw new Error(`当前会话位于实验 ${info.currentExperiment}，隔离临时目录只能使用当前实验，拒绝 ${wanted}。`)
      }
      return info.currentExperiment
    }
    if (wanted === '') {
      throw new Error(`多实验工作区需要 experiment 才能确定隔离临时目录（可选：${info.labs.join('、')}）。`)
    }
    const matched = info.labs.find(lab => lab.toLowerCase() === wanted.toLowerCase())
    if (matched === undefined) throw new Error(`未知实验 ${wanted}；现有实验：${info.labs.join('、')}。`)
    return matched
  }
  if (info.subprojectMode !== true) {
    if (wanted !== '') throw new Error(`单项目工作区不要指定 experiment。`)
    return null
  }
  if (info.currentSubproject !== null) {
    if (wanted !== '' && wanted.toLowerCase() !== info.currentSubproject.toLowerCase()) {
      throw new Error(`当前会话位于子项目 ${info.currentSubproject}，隔离临时目录只能使用当前子项目，拒绝 ${wanted}。`)
    }
    return info.currentSubproject
  }
  if (wanted === '') return null
  const matched = info.subprojects.find(name => name.toLowerCase() === wanted.toLowerCase())
  if (matched === undefined) throw new Error(`未知子项目 ${wanted}；现有子项目：${info.subprojects.join('、')}。`)
  return matched
}

/** 计算（不创建）本工作区/实验在系统临时目录里的隔离目录。 */
export function workspaceTemp(cwd, requestedExperiment, options = {}) {
  const info = inspectWorkspace(cwd, options)
  const experiment = selectTempExperiment(info, requestedExperiment)
  let canonical = info.root
  try { canonical = fs.realpathSync.native(info.root) } catch {}
  const key = createHash('sha256').update(normalizeForCompare(canonical)).digest('hex').slice(0, 12)
  const base = workspaceTempBase()
  const dir = path.join(base, key, experiment ?? 'single')
  return { info, experiment, dir, base }
}

/** 创建隔离临时目录（%TEMP%\\collab-notes\\<工作区hash>\\<labN|single>）。 */
export function createWorkspaceTemp(cwd, requestedExperiment, options = {}) {
  const target = workspaceTemp(cwd, requestedExperiment, options)
  fs.mkdirSync(target.dir, { recursive: true })
  return target
}

/** 只清理插件自己计算的隔离目录，绝不接受到任意路径。 */
export function cleanWorkspaceTemp(cwd, requestedExperiment, options = {}) {
  const target = workspaceTemp(cwd, requestedExperiment, options)
  const rel = path.relative(target.base, target.dir)
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`拒绝清理插件管理范围之外的目录：${target.dir}`)
  }
  const removed = fs.existsSync(target.dir)
  if (removed) fs.rmSync(target.dir, { recursive: true, force: true })
  try { fs.rmdirSync(path.dirname(target.dir)) } catch {}
  try { fs.rmdirSync(target.base) } catch {}
  return { ...target, removed }
}

function validateRecordInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('record 参数必须是对象。')
  }
  const cleaned = {}
  for (const [key, label] of REQUIRED_FIELDS) {
    if (typeof input[key] !== 'string' || input[key].trim() === '') {
      throw new Error(`record 缺少必填字段 ${key}（${label}）；失败或中断也必须记录。`)
    }
    if (input[key].length > MAX_FIELD_LENGTH) {
      throw new Error(`record 字段 ${key} 超过 ${MAX_FIELD_LENGTH} 个字符；请保持简洁，把长内容放入正式交付物。`)
    }
    cleaned[key] = input[key]
  }
  const status = input.status === undefined || input.status === '' ? '进行中' : input.status
  if (!STATUS_VALUES.includes(status)) {
    throw new Error(`record.status 只能是：${STATUS_VALUES.join('、')}。`)
  }
  cleaned.status = status
  if (input.title !== undefined) {
    if (typeof input.title !== 'string') throw new Error('record.title 必须是字符串。')
    if (input.title.length > 160) throw new Error('record.title 过长，请控制在 160 个字符以内。')
    cleaned.title = input.title
  }
  return cleaned
}

/**
 * 向唯一根记录追加一个步骤条目。
 * 多实验只改当前实验的 ## 分节；单项目只改「项目记录」分节。
 */
export function recordStep(cwd, rawInput, now = new Date(), options = {}) {
  const input = validateRecordInput(rawInput)
  const root = resolveWorkspaceRoot(path.resolve(cwd), options)
  return withWorkspaceLock(root, () => {
    const info = inspectWorkspace(cwd, options)
    const conflicts = conflictPaths(info)
    if (conflicts.length > 0) throw conflictError(info, conflicts)
    if (!info.recordExists) {
      throw new Error(`根目录记录尚未建立：${info.recordPath}。请先执行 agent_md action="bootstrap"（有 AGENTS.md 时先合并再删除）。`)
    }
    const experiment = selectExperiment(info, rawInput.experiment)
    const content = fs.readFileSync(info.recordPath, 'utf8')
    const sectionName = experiment ?? PROJECT_SECTION
    const source = normalizeSource(options.source)
    const handoffBody = renderHandoffBody(input, now, source)
    const block = renderRecord(input, now, source)
    let next = ensureSection(content, sectionName)
    next = upsertHandoff(next, sectionName, handoffBody)
    next = appendRecord(next, sectionName, block)
    writeTextAtomic(info.recordPath, next)
    return {
      path: info.recordPath,
      type: info.type,
      experiment,
      section: sectionName,
      title: normalizeRecordTitle(input.title),
      source,
    }
  })
}

/** 供插件守卫与测试使用：判断绝对路径是否指向工作区内被禁止的写入目标。 */
export function forbiddenWriteReason(root, cwd, rawTarget) {
  if (typeof rawTarget !== 'string' || rawTarget.trim() === '' || rawTarget.includes('\0')) return undefined
  const absolute = path.resolve(cwd, rawTarget.trim())
  if (!isInside(root, absolute)) return undefined
  const base = path.basename(absolute).toLowerCase()
  const rel = relativeDisplay(root, absolute)
  if (base === FORBIDDEN_FILENAME.toLowerCase()) {
    return `工作区协作规则禁止写入工作区内的 AGENTS.md（${rel}）。请先把有效内容合并进根目录 agent.md，再删除 AGENTS.md，不得并存。`
  }
  if (base === 'agent.md' && !samePath(absolute, path.join(root, RECORD_FILENAME))) {
    return `工作区协作规则禁止在工作区子目录创建或修改 agent.md（${rel}）。只能维护根目录唯一的 ${path.join(root, RECORD_FILENAME)}。`
  }
  return undefined
}

/** 工作区不是垃圾桶：判断文件写工具目标是否为明显的垃圾/临时产物（只拦写入/创建，删除类由工具分类放行）。 */
export function forbiddenJunkWriteReason(root, cwd, rawTarget) {
  if (typeof rawTarget !== 'string' || rawTarget.trim() === '' || rawTarget.includes('\0')) return undefined
  const absolute = path.resolve(cwd, rawTarget.trim())
  if (!isInside(root, absolute)) return undefined
  const rel = relativeDisplay(root, absolute)
  const segments = rel.split('/')
  const baseName = segments[segments.length - 1]
  const isJunkFile = TEMP_ARTIFACT_PATTERN.test(baseName) || EXACT_JUNK_NAMES.has(baseName.toLowerCase())
  const junkSegment = segments.find(segment => TEMP_DIR_PATTERN.test(segment))
  if (!isJunkFile && junkSegment === undefined) return undefined
  const what = junkSegment === undefined ? `垃圾/临时文件 ${rel}` : `垃圾目录 ${junkSegment}/ 里的文件 ${rel}`
  return `[工作区不是垃圾桶] 禁止写入工作区内的${what}。工作区不是垃圾桶，自己的垃圾自己丢：请用 agent_md(action: "temp") 获取系统临时隔离目录，结束时 cleanup: true 清掉；需要保留的转为正式交付物并按结构归位。`
}
