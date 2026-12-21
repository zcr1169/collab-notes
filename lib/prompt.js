// 注入模型上下文的规则文本与工作区快照。
import path from 'node:path'

/** 静态规则正文：每次系统提示组装时都会注入，适用于所有会话。 */
export const BASE_RULES = [
  '## 工作区协作与 agent.md 规则',
  '',
  '- 语言偏好（最高优先级）：内部思考（reasoning / thinking）必须始终使用简体中文，从第一个字开始，工具调用之间的分析、计划、取舍、自我检查也用中文；禁止英文思考或英文草稿。回复、文档和代码注释默认使用中文。仅代码标识符、命令、路径、原始日志/报错原文、专有名词可保留原样。用户明确指定其它输出语言时，仅该输出部分例外。',
  '',
  '开始操作前，先用 `agent_md` 工具（`action: "status"`）判定工作区并确认当前记录状态。',
  '',
  '### 1. 判定与 agent.md',
  '- 根目录直接包含 `lab6/`、`lab7/` 等 `lab数字` 子目录的是多实验工作区；否则按单项目工作区处理。',
  '- 每个工作区只允许根目录唯一的 `agent.md`；禁止 `AGENTS.md`。发现 `AGENTS.md` 或子目录 `agent.md`：先把有效内容合并进根 `agent.md` 的对应位置，再删除违规文件，不得并存。',
  '- 多实验工作区只在根 `agent.md` 中用 `## lab6`、`## lab7` 等 `## <实验目录名>` 分节；禁止在实验目录内建 `agent.md`；只更新当前实验分节，禁止混写、跨实验复制。',
  '- 单项目工作区只维护 `<工作区根目录>/agent.md`，子目录不得重复创建。',
  '- 单项目工作区若根目录下存在独立子项目目录（含 `package.json`、`pyproject.toml`、`Cargo.toml` 等项目标记文件，或根 `agent.md` 已有同名 `##` 分节），按子项目分节维护：`## <子项目目录名>`。每个子项目只写自己的分节，互不混写；根级/跨项目事项写在「项目记录」共享分节；禁止在子项目目录里建 `agent.md`。',
  '- 单项目子项目模式：会话目录在某个子项目内时自动只写当前子项目分节；会话在根目录时用 `record` 的 `experiment` 指定子项目目录名，省略则写共享「项目记录」。记录滞后与写入/收尾卡口只按当前或活跃子项目范围检测，其他子项目的文件更新不会阻塞本子项目；交接摘要各分节独立维护。',
  '- 不同工作区的 `agent.md` 不得混用。',
  '',
  '### 2. 临时产物',
  '- 缓存、日志、下载、临时脚本、测试输出、解压副本、备份等一律放系统临时目录：Windows `%TEMP%`，Linux/macOS `$TMPDIR` 或 `/tmp`。',
  '- 多实验按实验隔离：`%TEMP%\\lab6\\`、`%TEMP%\\lab7\\` 或 `$TMPDIR/lab6/`、`/tmp/lab7/` 等。',
  '- 不在工作区根目录或子目录建不必要的文件或目录；不因暂存新建工作区目录；结束清理，需要保留的转为正式交付物。',
  '- 单项目工作区的 `99_临时` 不能替代系统临时目录。临时产物规则与工作区规则冲突时，优先放系统临时目录。',
  '- 需要临时目录时调用 `agent_md(action: "temp")` 获取本工作区+实验在系统临时目录中的隔离目录；结束时用 `agent_md(action: "temp", cleanup: true)` 清理（或手动清理）。',
  '',
  '### 3. 增量更新',
  '- 每完成一个可识别步骤，立即调用 `agent_md`（`action: "record"`）增量更新对应记录。必填：`stage`（目标与阶段）、`completed`（已完成事项）、`decisions`（关键决策/结论/排错）、`files`（新增或修改文件、命令/接口）、`next`（下一步与待办）、`risks`（风险/阻塞/注意事项）；可选 `status`（进行中/已完成/失败/中断）、`title`、`experiment`（多实验为 labN；单项目子项目模式为子项目目录名）。',
  '- 换 agent、换预设或新会话接棒时，先调用 `agent_md(action: "handoff")`（`status` 也会附上）读取上一棒留下的交接摘要再继续。每次 `record` 会自动更新对应分节的「### 交接摘要」，历史步骤仍追加在后面。',
  '- 执行顺序：完成步骤 → 临时产物放入或清理至系统临时目录 → 更新当前工作区唯一的 `agent.md` → 下一步。',
  '- 失败或中断同样要记录：原因、已尝试方案、下一步建议。内容简洁、结构化、不含敏感信息。',
  '- 插件有写入前与收尾卡口：记录滞后时，写工具会被拒绝并提示先补记；回合结束前也会收到一次补记提醒。按提示记录即可，不要绕过。',
  '- `agent_md` 会拒绝跨实验/跨子项目写入和冲突状态；不要绕过它直接改违规文件。',
  '',
  '### 4. 结构约束',
  '- 多实验根目录示例：`agent.md`、`lab6/`、`lab7/`；实验目录只保留指定工程、报告和交付 zip。不建 `agent.md` 或临时文件，不随意移动、重命名、跨实验复制交付物。',
  '- 单项目保持既有结构：`01_交付`、`02_数据集`、`03_工具`、`04_实验记录`、`05_参考资料`、`06_归档`、`99_临时`、`agent.md`、`dface`、配置。新正式文件按类放入对应目录，不新建相似顶层目录，不随意移动既有目录或文件；确需新建先说明理由并复用现有结构，结束清理无用文件。',
  '',
  '### 5. 工作区不是垃圾桶（自己的垃圾自己丢）',
  '- 不要在工作区里放垃圾：缓存、日志、下载、临时脚本、测试输出、解压副本、备份、调试文件、构建中间产物、编辑器/系统垃圾等一律放系统临时目录（多实验按实验隔离），并在结束前清掉。',
  '- 自己的垃圾自己丢：谁产生谁负责清理，不要把清理责任留给用户或下一个 agent；工作区只放正式交付物和必要的项目文件，需要保留的转为正式交付物并按既有结构归位。',
  '- 不确定是不是垃圾的，不放工作区；禁止在工作区新建 tmp/temp/logs/cache/backups 之类垃圾目录，需要临时目录用 agent_md(action:"temp")。',
].join('\n')

/**
 * 最高优先级语言约束：独立成段并放在系统提示最前面（先于 HARNESS_IDENTITY），
 * 避免“思考用中文”被长规则或英文系统提示淹没。
 */
export const LANGUAGE_RULES = [
  '# 最高优先级语言约束：思考必须使用简体中文',
  '',
  '你的内部思考（reasoning / thinking）必须始终使用简体中文。从思考的第一个字开始就用中文；工具调用之间的分析、计划、取舍、自我检查和下一步决定全部用中文写。不得用英文思考，不得用英文写分析草稿，不得中英混杂写分析。',
  '',
  '仅代码标识符、命令、路径、原始日志/报错原文、专有名词可保留原样。回复、文档和代码注释默认使用中文。用户明确指定其它输出语言时，只对用户指定的输出部分从其要求；未指定的内部思考仍必须使用中文。',
  '',
  'CRITICAL: You MUST do ALL internal reasoning/thinking in Simplified Chinese from the very first token. Never write your analysis, plans, or self-checks in English. Keep only code identifiers, commands, paths, raw logs, and proper nouns in their original form.',
].join('\n')

function rel(root, file) {
  return path.relative(root, file).split(path.sep).join('/')
}

function typeText(data) {
  if (data.type === 'multi') return `多实验工作区（${data.labs.join('、')}）`
  if (data.subprojectMode === true) return `单项目工作区（子项目分节：${data.subprojects.join('、')}）`
  return '单项目工作区'
}

function staleScopeSuffix(data) {
  if (data.type !== 'single' || data.subprojectMode !== true) return ''
  return data.staleScope ? `（滞后范围：子项目 ${data.staleScope}）` : '（滞后范围：整个工作区）'
}

/** 工具 status 的完整中文报告。 */
export function renderStatusReport(data) {
  const lines = [
    '## 工作区规则检查结果',
    `- 工作区根目录：${data.root}`,
    `- 工作区类型：${typeText(data)}`,
    `- 唯一记录路径：${data.recordPath}（${data.recordExists ? '已存在' : '尚未建立'}）`,
  ]
  if (data.type === 'multi') {
    lines.push(`- 实验分节：${data.labs.map(lab => `## ${lab}`).join('、')}`)
    lines.push(`- 当前实验：${data.currentExperiment ?? '未定位（会话目录不在某个实验目录内；record 时必须显式提供 experiment）'}`)
  }
  if (data.type === 'single' && data.subprojectMode === true) {
    lines.push(`- 子项目分节：${data.subprojects.map(name => `## ${name}`).join('、')}`)
    lines.push(`- 当前子项目：${data.currentSubproject ?? (data.staleScope ? `${data.staleScope}（活跃子项目）` : '未定位（会话目录在根目录；record 用 experiment 指定子项目，省略写共享「项目记录」）')}`)
  }
  if (data.agentsFiles.length > 0) {
    lines.push(`- ⚠ 禁止的 AGENTS.md：${data.agentsFiles.map(file => rel(data.root, file)).join('、')}。先把有效内容合并进根 agent.md，再删除，不得并存。`)
  }
  if (data.nestedAgentFiles.length > 0) {
    lines.push(`- ⚠ 违规的子目录 agent.md：${data.nestedAgentFiles.map(file => rel(data.root, file)).join('、')}。合并进根记录对应分节后删除，不得并存。`)
  }
  if (data.scanTruncated) lines.push('- ⚠ 工作区扫描触发上限（文件数或目录深度），可能仍有未列出的冲突，请人工确认更深或更大的目录。')
  if (data.recordExists) {
    lines.push(data.stale.count > 0
      ? `- ⚠ 记录滞后：${data.stale.count} 个工作区文件晚于 agent.md 修改（${data.stale.files.map(file => file.path).join('、')}）${staleScopeSuffix(data)}。完成当前步骤后立即用 agent_md record 补记。`
      : `- 记录同步状态：未发现晚于 agent.md 的工作区文件${staleScopeSuffix(data)}。`)
  }
  lines.push('', '建议下一步：')
  if (data.agentsFiles.length > 0 || data.nestedAgentFiles.length > 0) {
    if (data.recordExists) {
      lines.push('1. 先处理冲突：读取违规文件，把有效内容合入根 agent.md 的对应位置，确认无遗漏后删除违规文件，再用 agent_md record 记录。')
    } else {
      lines.push('1. 先处理迁移：读取违规文件，用普通写工具创建根 agent.md（守卫允许写根 agent.md），把有效内容与骨架合并进去，再删除违规文件；随后 status 复核并用 record 记录（缺少的分节会自动追加）。')
    }
  } else if (!data.recordExists) {
    lines.push('1. 调用 agent_md(action: "bootstrap") 建立根 agent.md。')
  } else {
    lines.push('1. 每个可识别步骤完成后调用 agent_md(action: "record")，只写当前实验/子项目分节（单项目写「项目记录」；子项目模式根目录用 experiment 指定子项目，省略写共享「项目记录」）。')
  }
  lines.push('- 临时产物只放系统临时目录；多实验按 %TEMP%\\<实验名>\\ 或 $TMPDIR/<实验名>/ 隔离，结束清理。')
  return lines.join('\n')
}

/** 整洁检查的模型可读报告；只提示，不强制改动目录结构。 */
export function renderLintReport(lint) {
  const lines = ['## 整洁检查']
  if (lint.tempArtifactCount > 0) {
    const suffix = lint.tempArtifactCount > lint.tempArtifacts.length ? ` 等 ${lint.tempArtifactCount} 个` : ''
    lines.push(`- ⚠ 可疑临时产物：${lint.tempArtifacts.join('、')}${suffix}。缓存/日志/临时脚本/测试输出/备份应放系统临时目录，自己的垃圾自己丢，结束前清理；需要保留的转为正式交付物。`)
  }
  if (lint.tempDirs.length > 0) {
    lines.push(`- ⚠ 工作区临时/日志目录：${lint.tempDirs.join('、')}。工作区不是垃圾桶，确认没有垃圾，自己丢干净再收尾。`)
  }
  if (lint.missingStandardDirs.length > 0) {
    lines.push(`- ⚠ 单项目结构提示：已采用标准目录但缺少 ${lint.missingStandardDirs.join('、')}（不强制创建；按实际结构处理）。`)
  }
  if (lint.emptyLabs.length > 0) {
    lines.push(`- ⚠ 空实验目录：${lint.emptyLabs.join('、')}。检查是否仍需保留或缺少指定交付物。`)
  }
  if (lines.length === 1) lines.push('- 未发现可疑临时产物或结构提示。工作区不是垃圾桶，自己的垃圾自己丢；继续保持。')
  lines.push('- 工作区不是垃圾桶：临时文件请用 `agent_md(action: "temp")` 获取本工作区/实验的隔离目录；结束时用 `agent_md(action: "temp", cleanup: true)` 清理，自己的垃圾自己丢。')
  return lines.join('\n')
}

/** 拼到系统提示里的当前工作区快照。 */
export function renderWorkspaceSnapshot(data) {
  const lines = [
    '### 当前工作区快照（自动识别）',
    `- 工作区根目录：${data.root}`,
    `- 工作区类型：${typeText(data)}`,
    `- 唯一记录：${data.recordPath}（${data.recordExists ? '已存在' : '尚未建立'}）`,
  ]
  if (data.recordExists) lines.push('- 交接：用 agent_md(action: "handoff") 读取上一棒摘要；status 也会附带交接摘要。')
  if (data.type === 'multi') {
    lines.push(`- 当前实验：${data.currentExperiment ?? '未定位（当前目录不在实验目录内，record 必须显式传 experiment）'}`)
  }
  if (data.type === 'single' && data.subprojectMode === true) {
    lines.push(`- 子项目分节：${data.subprojects.map(name => `## ${name}`).join('、')}`)
    const activeSubproject = data.currentSubproject ?? data.staleScope
    lines.push(activeSubproject
      ? `- 当前子项目：${activeSubproject}（只写 ## ${activeSubproject} 分节，互不混写）`
      : '- 当前子项目：未定位（当前目录在根目录；record 用 experiment 指定子项目，省略写共享「项目记录」）')
  }
  if (data.agentsFiles.length > 0) {
    lines.push(`- ⚠ 发现禁止的 AGENTS.md：${data.agentsFiles.map(file => rel(data.root, file)).join('、')}。必须先合并有效内容进根 agent.md 再删除，不得并存。`)
  }
  if (data.nestedAgentFiles.length > 0) {
    lines.push(`- ⚠ 发现违规的子目录 agent.md：${data.nestedAgentFiles.map(file => rel(data.root, file)).join('、')}。必须并入根记录的对应分节后删除，不得并存。`)
  }
  if (data.scanTruncated) lines.push('- ⚠ 工作区扫描触发上限（文件数或目录深度），可能还有未列出的冲突，请人工确认更深或更大的目录。')
  if (!data.recordExists && data.agentsFiles.length === 0 && data.nestedAgentFiles.length === 0) {
    lines.push('- 待办：先调用 agent_md(action: "bootstrap") 建立根 agent.md。')
  } else if (data.recordExists) {
    lines.push(data.stale.count > 0
      ? `- ⚠ 记录滞后：检测到 ${data.stale.count} 个工作区文件晚于 agent.md（如 ${data.stale.files.map(file => file.path).join('、')}）${staleScopeSuffix(data)}。完成当前步骤后立即调用 agent_md(action: "record") 补记。`
      : `- 记录同步：未发现晚于 agent.md 的工作区文件${staleScopeSuffix(data)}。`)
  }
  return lines.join('\n')
}

function debtFilesText(debt) {
  const listed = debt.files.map(file => file.path).join('、')
  return debt.count > debt.files.length ? `${listed} 等 ${debt.count} 个文件` : listed
}

function debtLocationText(info) {
  if (info.type === 'multi' && info.currentExperiment !== null) return `（当前实验：${info.currentExperiment}）`
  if (info.type === 'single' && info.subprojectMode === true && info.staleScope) return `（子项目：${info.staleScope}）`
  return ''
}

/** 写入卡口拒绝写工具时返回给模型的理由。 */
export function renderPreWriteDebt(info, debt) {
  if (debt.kind === 'own') {
    const nextAction = info.recordExists
      ? '请先调用 agent_md(action: "record") 补记你的这一步'
      : '根目录 agent.md 尚未建立：请先调用 agent_md(action: "bootstrap")，再调用 agent_md(action: "record") 补记你的步骤'
    return `[协作手记] 你本轮还有文件改动没有记账（${debtFilesText(debt)}）${debtLocationText(info)}。${nextAction}，再继续写操作；不要绕过。`
  }
  if (debt.kind === 'stale') {
    return `[协作手记] 记录滞后：检测到 ${debt.count} 个工作区文件晚于 agent.md（${debtFilesText(debt)}）${debtLocationText(info)}。请先调用 agent_md(action: "record") 补记已完成步骤，再继续写操作；不要绕过。`
  }
  return '[协作手记] 本次会话已修改工作区文件，但根目录 agent.md 尚未建立。请先调用 agent_md(action: "bootstrap") 建立唯一根记录，并用 record 写入本步骤，再继续写操作。'
}

/** 收尾卡口通过 steer 发回模型的提醒。 */
export function renderTurnStoppingNudge(info, debt) {
  if (debt.kind === 'own') {
    const nextAction = info.recordExists
      ? '请先调用 agent_md(action: "record") 写入本步骤的六字段记录'
      : '根目录 agent.md 尚未建立：请先调用 agent_md(action: "bootstrap")，再调用 agent_md(action: "record") 写入本步骤记录'
    return `[协作手记] 收尾前检查：你本轮还有未记录的文件改动（${debtFilesText(debt)}）${debtLocationText(info)}。${nextAction}；若临时产物还没清理，先按规则放回系统临时目录或清理。完成后简要结束回复，不要跳过补记。`
  }
  if (debt.kind === 'stale') {
    return `[协作手记] 收尾前检查：工作区记录仍滞后，检测到 ${debt.count} 个文件晚于 agent.md（${debtFilesText(debt)}）${debtLocationText(info)}。请先调用 agent_md(action: "record") 写入本步骤的六字段记录；若临时产物还没清理，先按规则放回系统临时目录或清理。完成后简要结束回复，不要跳过补记。`
  }
  return '[协作手记] 收尾前检查：根目录 agent.md 尚未建立，但本次会话已修改工作区文件。请按规则先建立根 agent.md：无冲突时调用 agent_md(action: "bootstrap")；若存在 AGENTS.md 或子目录 agent.md，先把有效内容合并进根 agent.md 并删除违规文件，再调用 agent_md(action: "record") 写入本步骤记录，然后结束回复。'
}

/** 交接摘要读取结果的模型可读文本。 */
export function renderHandoffReport(result) {
  const { info, entries } = result
  const lines = ['## 交接摘要']
  if (!info.recordExists) {
    lines.push('- 根目录 agent.md 尚未建立，暂无交接摘要。')
    return lines.join('\n')
  }
  if (info.type === 'multi' && info.currentExperiment === null && entries.length > 1) {
    lines.push(`- 当前不在某个实验目录内；下面列出 ${entries.length} 个实验分节的最新交接摘要。`)
  }
  if (info.type === 'single' && info.subprojectMode === true && info.currentSubproject === null && entries.length > 1) {
    lines.push(`- 当前会话在根目录且未指定子项目；下面列出 ${entries.length} 个分节的最新交接摘要。`)
  }
  if (entries.length === 0) lines.push('- 暂无交接摘要。')
  for (const entry of entries) {
    lines.push('', `### ${entry.section}`, entry.summary ?? '- 暂无交接摘要；该分节还没有 record 记录。')
  }
  return lines.join('\n')
}
