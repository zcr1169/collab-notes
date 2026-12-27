# 协作手记

DSH Host-only 插件「协作手记」：把工作区协作与 `agent.md` 规则直接装进每个会话。

## 安装

需要 DeepSeek Harness（`engines.dsh: ^0.3.0-rc.2 || ^0.4.0-rc.1`，同时支持 0.3.x 与 0.4.x；已在 0.4.0-rc.1 上验证）。克隆本仓库后，把插件目录安装到当前 profile：

```text
plugin_manager action=install_bundle target=<本仓库所在目录>
```

安装后在插件页确认「协作手记」已启用；修改源码后可通过 `plugin_manager action=set_plugin target=@local/collab-notes enabled=true` 重载。

## 功能

- **规则注入**：在系统提示中加入完整规则，并附带当前工作区快照（类型、当前实验、唯一记录路径、冲突与记录滞后提醒）。
- **工作区判定**：优先取 DSH 已登记工作区（`workspaceRegistry`）中包含会话目录的最具体根；没有注册表或没有匹配时，才回退到路径启发式：根目录直接含 `labN/` 子目录的按多实验工作区处理，否则按单项目处理；会话目录在子目录时向上寻找最近的根记录、可用的 `.git`，或当前所在的 `labN` 的父目录。向上寻找会跳过用户主目录及其上级的 `.git`，避免主目录的 dotfiles 仓库或临时目录误当根。
- **`agent_md` 工具**：只允许维护工作区根目录唯一的 `agent.md`。
 - **子项目分节（1.5）**：单项目工作区根目录下的独立子项目（直属子目录含 `package.json`、`pyproject.toml`、`Cargo.toml`、`go.mod` 等项目标记文件，或根 `agent.md` 已有同名 `##` 分节）按 `## <子项目目录名>` 分节维护。会话在子项目内自动只写当前子项目；根目录会话用 `experiment` 指定子项目，省略写共享「项目记录」。交接摘要各分节独立；滞后检测与写入/收尾卡口按当前/活跃子项目范围过滤。
- **活跃子项目持久化（1.6）**：根目录会话上次 `record` 的子项目按会话 id 记在系统临时目录，重载/重启后自动恢复滞后范围，不写工作区。
- **写入守卫**：对带路径或补丁参数的常见 DSH 写工具，拒绝写入工作区 `AGENTS.md` 与非根目录的 `agent.md`，并拦截明显垃圾/临时文件和 `tmp/temp/logs/cache/backups` 垃圾目录。
- **写入前卡口与收尾卡口**：记录滞后时实际拦住下一步写入，并在回合结束前提醒补记，见下文。
- **交接摘要**：每次 `record` 自动更新当前分节顶部的「### 交接摘要」，换 agent/预设/新会话时用 `handoff` 或 `status` 直接接上，不用翻完整日志。
- **整洁检查与隔离临时目录**：`status` 提示可疑临时产物与结构缺项；`temp` 给出本工作区/实验在系统临时目录里的隔离目录并支持清理；子项目/实验目录删除后遗留在根 agent.md 中的插件旧分节也会在整洁检查里提示。
- **原子写与跨进程锁**：`bootstrap` / `record` 按工作区加锁并原子替换 `agent.md`，避免丢失更新与半写文件。
- **工作区不是垃圾桶**：规则正文与全局指令都明确“工作区不是垃圾桶，自己的垃圾自己丢”；垃圾一律放系统临时目录、谁产生谁清理，不留给用户或下一个 agent；明显垃圾写入会被路径守卫硬拦，`status` 整洁检查点名已有垃圾。

## 强制卡口（1.1+）

- **写入前卡口**：本人有尚未 record 的成功文件改动（`tools/result` 按 agent 记 dirty），或已有根 `agent.md` 且存在比它更新的工作区文件时，文件写工具会在执行前被 `tools/pre-execute` 拒绝，并提示先调用 `agent_md(action:"record")` 补记。自有 dirty 能覆盖删除文件、变动被别处刷新 mtime 等情况。读工具、shell、`agent_md` 本身不受此卡口影响。
- **无根记录时**：若本次会话创建后已经改动了工作区文件，却还没有根 `agent.md`，写工具会被要求先 `bootstrap` 并补记。
- **收尾卡口**：回合将要结束时由 `agent/turn-stopping` 再检查一次。若记录仍滞后，回调会用 `agent.steer()` 发回一条自定义来源的补记提醒，让模型多走一步；每个回合最多一次，不会无限循环。
- **冲突迁移优先**：存在 `AGENTS.md` 或子目录 `agent.md` 时，欠账卡口不会拦写根 `agent.md` 或编辑记录，避免“先补记才能迁移、先迁移才能补记”的死锁。

## 交接摘要：给下一棒 agent 看（1.2）

- **存放位置**：单项目在工作区的 `## 项目记录` 分节顶部，多实验在当前 `## labN` 分节顶部，标题为 `### 交接摘要`，由 `<!-- collab-notes:handoff:start/end -->` 标记包住。**不写全文件顶部、不跨实验汇总**，因此仍满足“多实验只更新当前实验分节”。
- **字段**：更新时间、来源（`agent <session短id> · preset <预设> · <provider>/<model>`；短 id 会去掉 `session-` 前缀再取前 8 位，取不到的项省略）、步骤状态、目标与阶段、最近完成、关键决策/结论、下一步与待办、风险/阻塞/注意事项。前三个必填/自动字段之外的五个内容字段来自本次 `record` 的 `stage/completed/decisions/next/risks`。
- **自动维护**：每次 `record` 在同一分节内覆盖更新交接摘要，并在分节末尾追加带 `- 记录来源：…` 的完整步骤条目；旧步骤不丢，历史仍可追溯。
- **读取**：`agent_md(action:"handoff")` 只读返回摘要；`status` 末尾也会附上。单项目/当前实验目录内读对应分节；多实验在根目录可省略 `experiment` 读取所有实验摘要，或指定一个 lab。当前目录在实验内时不允许读别的实验。
- **接入旧记录**：升级后第一次 `record` 会把缺失的交接摘要插入当前分节顶部（位于已有步骤之前），并立即用这次记录填充；旧步骤原样保留。
- **跨预设工具兼容**：写工具识别不再只认固定 `write/edit/apply_patch` 名单，而是“显式写名（write/edit/patch/str_replace/create_file/replace_in_file 等）或变更动词 + 路径/补丁参数”，可识别 `ops_*`、`file_*`、`filesystem_*`、`mcp__*__write_file` 等常见写法；只读前缀（read/get/list/glob/grep/search 等）与无路径参数的 `create_goal`、`team_task_create` 不会误判。`delete_file/remove_file` 计入自有 dirty 与欠账卡口，但不进 AGENTS.md 路径守卫，方便把合并后的 `AGENTS.md` 删掉。

## 整洁检查与隔离临时目录（1.3）

- `status` 会在规则检查、交接摘要之外附上 `## 整洁检查`：
  - 可疑临时/垃圾产物：`.tmp`、`.temp`、`.log`、`.bak`、`.orig`、`.old`、`.swp`、`.swo`、`.part`、`.crdownload`、`.dmp`、`.pyc`、`.pyo`、`.class`、`.o`、`.pdb`、`.ilk`、`.idb`、`.tsbuildinfo`、`.eslintcache`、`.stylelintcache` 等后缀，`~` 结尾，以及精确名 `.DS_Store`、`Thumbs.db`、`ehthumbs.db`、`desktop.ini`（工作区内遇到即警告，不自动移动/删除）。
  - 工作区内的 `tmp/`、`temp/`、`log/`、`logs/`、`cache/`、`backup(s)/` 目录（根目录以及多实验的 `labN/` 下一层；`99_临时` 作为单项目结构目录不因名字被警告）。
  - 单项目结构：只在已经存在任意标准目录时提示缺少哪些（`01_交付`、`02_数据集`、`03_工具`、`04_实验记录`、`05_参考资料`、`06_归档`、`99_临时`、`dface`）；不强制创建标准目录，避免把非标准项目刷屏。
  - 多实验空 `labN/` 目录提醒。
  - 已失效的旧分节：根 agent.md 中带插件交接摘要标记或「记录来源」、但标题既非「项目记录」也不属于现存 lab/子项目目录的 ## 分节（子项目或实验目录被删除后的遗留）会列出并建议手工归档或删除；插件不会自动删除历史记录，用户手写的普通 ## 分节不会被误报。
  - 扫描上限（5000 个文件、8 层目录）仍然生效，触顶显示的漏扫提示同样适用于整洁检查。
- 隔离临时目录：`agent_md(action:"temp")` 创建并返回 `%TEMP%\\collab-notes\\<工作区哈希>\\<labN|single>`（Linux/macOS 用 `os.tmpdir()`）。多实验在根目录必须带 `experiment`，在实验目录内锁定当前实验；单项目不要传 `experiment`。`cleanup: true` 只删除该隔离目录（及其空父目录），不碰工作区；同名 lab 在其它工作区不会误删。

## 工作区不是垃圾桶（1.4）

- 规则正文新增第 5 节「工作区不是垃圾桶（自己的垃圾自己丢）」：缓存、日志、下载、临时脚本、测试输出、解压副本、备份、调试文件、构建中间产物、编辑器/系统垃圾等一律放系统临时目录并按实验隔离，结束前清掉；工作区只放正式交付物和必要项目文件；谁产生谁清理，不把清理责任留给用户或下一个 agent；不确定的别放，不新建 `tmp/temp/logs/cache/backups` 之类垃圾目录。
- 路径守卫（`tools.guard`）对带路径/补丁的文件写工具硬拦三类垃圾：
  1. 垃圾/临时文件名：`.tmp/.temp/.log/.bak/.orig/.old/.swp/.swo/.part/.crdownload/.dmp/.pyc/.pyo/.class/.o/.pdb/.ilk/.idb/.tsbuildinfo/.eslintcache/.stylelintcache` 后缀，或以 `~` 结尾；
  2. 精确名 `.DS_Store`、`Thumbs.db`、`ehthumbs.db`、`desktop.ini`（大小写不敏感）；
  3. 目标位于工作区内 `tmp/temp/log(s)/cache/backup(s)` 目录下。
  - `.obj`（常见 3D 正式模型文件）有意不拦；普通文件名也不会被误拦。
  - 删除类工具不经过该守卫，允许清理垃圾；shell/脚本直接写垃圾不会被路径守卫拦，仍由整洁检查、mtime 卡口与规则兜底。`status` 整洁检查同步识别新增垃圾模式。

## 子项目分节（1.5）

- **适用**：单项目工作区（根目录无 labN）下同时存放多个独立项目（例如多个 DSH 插件）。根目录直属子目录满足任一即为子项目：含项目标记文件 `package.json`、`pyproject.toml`、`Cargo.toml`、`go.mod`、`pom.xml`、`build.gradle`、`build.gradle.kts`、`composer.json`、`Gemfile`、`mix.exs`、`pubspec.yaml`、`Makefile`、`CMakeLists.txt`、`*.csproj`、`*.sln`、`*.fsproj`、`*.vbproj`；或根 `agent.md` 已有同名 `## <目录名>` 分节。`labN`、忽略目录（`node_modules`、`.git` 等）、标准结构目录（`01_交付` 等）与 `tmp/logs/cache/backups` 不算子项目。
- **分节与独立性**：每个子项目只写自己的 `## <子项目目录名>` 分节，交接摘要与历史步骤互不混写；根级/跨项目事项写共享「## 项目记录」。首次 `bootstrap` 会建立共享分节与现有子项目分节。
- **写到哪里**：会话目录在子项目内时自动锁定该子项目，传其他 `experiment` 会被拒绝；会话在根目录时用 `experiment` 指定子项目目录名（大小写不敏感），省略则写共享「项目记录」；未知子项目报错并列出可选。
- **滞后范围**：子项目模式下只统计当前/活跃子项目目录内比 `agent.md` 新的文件，其他子项目的更新不会阻塞本子项目。活跃子项目依次取：cwd 所在子项目 → 本会话最近一次 `record` 命中的子项目（内存记忆 + 系统临时目录按会话持久化，重载/重启后可恢复） → 本次会话 dirty 文件唯一命中的子项目 → 都没有则回到整个工作区。`status`、系统提示快照、卡口提醒都会标注滞后范围。
- **读取与临时目录**：`handoff`/`status` 在子项目内只读当前分节；在根目录可读全部或指定 `experiment`。`temp` 临时目录按子项目隔离到 `%TEMP%\collab-notes\<工作区哈希>\<子项目名>`；根目录省略 `experiment` 时使用共享 `single` 目录。
- **迁移**：已有单项目记录无需手工改动：旧「## 项目记录」保留为共享分节，下一次指定子项目的 `record` 会自动创建 `## <子项目目录名>` 分节并插入独立交接摘要。

## 活跃子项目持久化（1.6）

- 根目录会话每次成功 `record` 指定子项目后，插件会在系统临时目录的 `collab-notes-active.jsonl` 里追加一行（工作区根、会话 id、子项目名、时间），不写入工作区；可用环境变量 `COLLAB_NOTES_ACTIVE_STATE` 覆盖该文件路径（测试用）。
- 插件重载或 DSH 重启后，同一会话 id 再次调用 `status`、写工具或 `record` 时自动恢复上次的活跃子项目，继续只按该子项目目录检测滞后与卡口，不会被其他子项目的改动误拦；系统提示快照同样显示恢复后的子项目。
- 写共享「项目记录」（根目录 `record` 省略 `experiment`）会为该会话追加一条 `subproject: null`，清除活跃子项目；状态文件不存在、被系统清理或记录的子项目目录已不存在时回退到原有推断（dirty 唯一命中 / 全局范围）。
- 状态文件超过 1000 行（`COLLAB_NOTES_ACTIVE_STATE_MAX` 可覆盖）时会自动原子压缩为每个 root+会话仅保留最新一条，并清理超过 30 天未更新的条目；也可按需手动删除该临时文件，不影响工作区记录。

## 原子写、跨进程锁与 shell 写（1.3）

- `bootstrapWorkspace` / `recordStep` 现在先取按工作区根路径哈希的锁文件 `%TEMP%\\collab-notes-<hash>.lock`（`wx` 创建，4 秒超时，超过 15 秒视为崩溃遗留锁），在锁内重新读取并修改，再通过同目录临时文件 `.agent.md.<pid>.<随机>.tmp` + `rename` 原子替换，最后 `finally` 清临时名并释放锁。读操作不取锁；写失败或校验失败会释放锁并保留原记录。
- **锁只覆盖本插件发起的写入**：多个 DSH 进程/会话同时调用 `record` 不再丢更新或写半截；不遵守该锁的外部编辑器、其它脚本直接改 `agent.md` 仍可能覆盖（写前检查无法阻止外部进程）。
- **shell 启发式**：`bash/sh/zsh/pwsh/powershell/shell/terminal/ops_bash/ops_pwsh/run_command/execute_command` 等命令若含重定向、`rm/mv/cp/touch/mkdir/chmod`、PowerShell `Set-Content/Add-Content/Out-File/New-Item/Remove-Item/Move-Item/Copy-Item`、`sed -i`、`writeFileSync/appendFile/...`、`open(...,'w')` 等模式，会被当作文件变更工具：欠账时 `tools/pre-execute` 直接拦，成功后记自有 dirty；纯读 shell（`pytest`、`git status`、`ls`、`Get-Content`）照常放行。**其它复杂脚本写法仍可能识别不到**，这些由 mtime 收尾卡口/下一轮快照兜底。重定向识别已排除 `=>`、`->`、`>=` 与 `2>&1` 等非写语法，并支持 `2>`、`&>` 等写法。
- `inspectWorkspace` 改为单次有界遍历同时收集冲突文件、滞后文件和可疑临时产物；`status` 复用这次结果读取交接摘要，不再重复扫描。

## 工具用法

| action | 作用 |
| --- | --- |
| `status` | 只读检查工作区类型、根记录与当前实验/子项目、违规文件、滞后范围与较 `agent.md` 更新的工作区文件，并附上交接摘要与整洁检查。 |
| `bootstrap` | 首次建立根 `agent.md` 骨架。多实验自动写入现有 lab 的 `## labN` 分节；单项目子项目模式写入共享「项目记录」与现有子项目分节；无子项目的单项目写入「项目记录」分节。存在 `AGENTS.md` 或子目录 `agent.md` 时拒绝，避免覆盖或误删内容。 |
| `handoff` | 只读返回对应分节的最新交接摘要。多实验/子项目在根目录可省略 `experiment` 读全部，或指定一个现有实验/子项目；在实验或子项目目录内锁定当前分节。 |
| `record` | 向当前记录的对应分节追加一条结构化步骤记录并自动刷新该分节交接摘要；多实验只改当前实验分节（会话在 `labN` 内时锁定该实验；在根目录时必须用 `experiment` 明确指定一个现有实验）；单项目子项目模式只写当前/指定子项目分节（根目录省略 `experiment` 写共享「项目记录」）；无子项目的单项目禁止传 `experiment`。 |

`record` 必填字段：`stage`、`completed`、`decisions`、`files`、`next`、`risks`；可选 `status`（`进行中` / `已完成` / `失败/中断`，默认 `进行中`）、`title`、`experiment`。字段多行内容会缩进保存，避免伪造二级标题。六个必填字段由运行时逐项校验并返回中文错误。

## 冲突迁移：已有 `AGENTS.md` 或子目录 `agent.md`

`bootstrap` 和 `record` 在冲突存在时会拒绝，因为插件不做语义合并，也不会替你删除文件。按以下顺序处理：

1. 读取违规文件，把有效内容合入根 `agent.md` 的对应位置（多实验按实验分节；只合并所属实验的内容）。
2. 若根 `agent.md` 尚不存在，先用普通文件写工具创建它，把有效内容与骨架合并进去。守卫允许写根 `agent.md`，只拦截 `AGENTS.md` 与子目录 `agent.md`。
3. 确认无遗漏后删除违规文件；`agent_md status` 应报告无冲突。
4. 再调用 `agent_md record`；根记录缺少的对应分节（`## labN` 或 `## 项目记录`）会自动追加到文件末尾。

## 行为边界

- 冲突合并涉及语义判断，插件不会擅自删除或重写 `AGENTS.md`、子目录 `agent.md`；它检测并拒绝共存状态，由模型先读、合并、再删。
- 滞后提醒通过文件修改时间与有界扫描（最多 5000 个文件、8 层目录）做启发式判断，不追踪 shell 内写入，也不替代模型按步骤记录；触发上限时会提示可能漏扫。自有 dirty 记录只在当前 DSH 进程内有效，重启后只剩 mtime 兜底。
- 路径守卫只覆盖被识别为文件写工具且带可识别路径/补丁参数的调用；shell 重定向、脚本内写入、只读前缀命名或其它参数形态不会被它拦截，仍由提示、`status` 检查与人工核对兜底。写入前卡口也覆盖常见 shell 写命令的启发式，但复杂脚本可能漏识别；未在动作前拦下的改动由收尾卡口与下一轮快照通过 mtime 检测。垃圾文件/目录识别按名称与路径启发式，不判断文件内容；若项目确有名为 `.log` 等正式文件，请改名或归档到正式交付物，而不是放进工作区。
- 收尾卡口只提醒一次；如果模型仍不补记就再次尝试结束回合，插件不会无限 steer。插件自身的读写已有跨进程锁与原子替换；外部程序直接编辑 `agent.md` 不受锁保护。
- 子项目识别与活跃范围是名称/标记文件与路径启发式：只有含项目标记文件或已有同名分节的直属子目录才算子项目；活跃子项目依次按 cwd、最近一次 record（按会话持久化到系统临时目录，重载/重启后可恢复；临时文件被清理时回退）、dirty 文件唯一命中推断，无法判断（例如根目录新会话且 dirty 跨多个子项目）时回退到整个工作区范围。滞后范围过滤只作用于单项目子项目模式，多实验与无子项目的单项目仍按整个工作区统计。
- 默认只扫描工作区，不读取工作区外的全局 `AGENTS.md`，也不会修改其他工作区。
- 英文语言只提供标题与简介，详情页回退到本中文 README。

## 文件

- `index.js`：注册提示段、`agent_md` 工具、路径守卫、写入前卡口与收尾卡口。
- `lib/workspace.js`：工作区判定（注册表优先 + 启发式兜底）、单次巡检、整洁检查、交接摘要读写、安全追加、原子写与跨进程锁、隔离临时目录、记录欠账与路径守卫判断函数。
- `lib/prompt.js`：规则正文、快照/状态/整洁检查/交接摘要与卡口提醒文案渲染。
- `test/run-tests.mjs`：随包回归测试（`npm test` 或 `node test/run-tests.mjs`），覆盖摘要、分节隔离、跨预设/Shell 识别、dirty/卡口、整洁、temp、锁并发与原子写。
- `cordis.patch.yml`、`package.json`、`locale/*.json`、`icon.svg`：bundle 清单与展示资源。

## 兼容性与版本记录

- **1.1**：新增写入前卡口、收尾提醒与注册表优先的工作区根判定。没有 `workspaceRegistry` 服务时自动回退到路径启发式。收尾提醒使用自定义 user 消息来源 `collab-notes:turn-stopping`，由 DSH 会话日志持久化。
- **1.2**：`agent_md` 新增 `handoff` 动作；`record` 自动刷新当前分节交接摘要并写入来源；`status` 附带交接摘要；跨预设/MCP 写工具识别与自有 dirty 跟踪。`agent_md` 既有 status/bootstrap/record 参数与记录分节/六字段结构不变。
- **1.3**：`status` 附整洁检查；新增 `temp` 动作（`cleanup: true` 清理）；`bootstrap`/`record` 加跨进程锁与原子替换；`inspectWorkspace` 单次遍历；常见 shell 写命令纳入欠账卡口与 dirty；正式回归测试入包。
- **1.3.1**：在插件规则正文加入中文语言偏好，与全局指令 `~/.dsh/AGENTS.md` 的「语言偏好（通用）」保持一致。
- **1.4**：新增「工作区不是垃圾桶（自己的垃圾自己丢）」规则与全局指令同步；路径守卫硬拦明显垃圾/临时文件及 `tmp/temp/logs/cache/backups` 垃圾目录；整洁检查垃圾模式扩容并加入 `.DS_Store`/`Thumbs.db` 等；回归测试补齐垃圾守卫断言。
- **1.4.1**：语言偏好从软性“默认”改为强制；新增独立 `LANGUAGE_RULES` 系统提示段，order 放在 `HARNESS_IDENTITY` 之前，中文主约束附英文强调句；全局 `~/.dsh/AGENTS.md` 同步改为强制措辞，禁止英文思考或英文草稿。
- **1.5**：单项目工作区新增子项目分节模式（见上）：自动识别根目录直属子项目、各分节独立交接摘要、按当前/活跃子项目过滤滞后与卡口、子项目隔离临时目录；`describeWorkspace` 新增 `subprojects`/`currentSubproject`/`subprojectMode`，`inspectWorkspace` 新增 `staleScope`；导出 `listSubprojects`/`subprojectForPath`。回归测试增加子项目识别/入口与活跃范围卡口两项。
- **1.5.1**：按用户要求移除“强制中文思考”规则：删除独立系统提示段 `collab-notes:language-preference`（`LANGUAGE_RULES`）、规则正文中的语言偏好条目、插件简介中的相关描述与对应测试；全局 `~/.dsh/AGENTS.md` 的「语言偏好（强制，最高优先级）」段同步删除。历史版本 1.3.1/1.4.1 的条目仅作记录保留。
- **1.5.2**：修复 shell 写启发式把箭头（`=>`、`->`）与比较（`>=`）误判为重定向的问题，并支持 `2>`、`&>` 等 fd/合并重定向；`status` 整洁检查新增「已失效的旧分节」提示（`inspectWorkspace`/`lintWorkspace` 新增 `orphanSections`），子项目/实验目录删除后遗留的插件旧分节会被点名，但不自动删除历史；回归测试增至 12 项。
- **1.6.0**：活跃子项目按会话持久化到系统临时目录（`collab-notes-active.jsonl`，可用 `COLLAB_NOTES_ACTIVE_STATE` 覆盖），重载/重启后根目录会话自动恢复上次 `record` 的子项目滞后范围；写共享「项目记录」清除该会话的活跃子项目；状态文件不写工作区，读写失败时静默退化为内存记忆。回归测试增至 13 项。
- **1.6.1**：活跃子项目状态文件从只追加改为有界整理：超过 1000 行时原子压缩为每个 root+会话仅保留最新一条并清理 30 天前旧条目，可用 `COLLAB_NOTES_ACTIVE_STATE_MAX` 覆盖阈值；压缩失败静默退化不影响 record。回归测试增至 14 项。
- **1.6.2**：适配 DeepSeek Harness 0.4.0-rc.1：`engines.dsh` 扩展为 `^0.3.0-rc.2 || ^0.4.0-rc.1`，同时保留 0.3.x 兼容。0.4 中插件被 `incompatible-version` 拒绝后运行时不会生成条目，重载需用 bundle 级启用 `plugin_manager action=set_bundle target=@local/collab-notes enabled=true`（或重启 DSH）。
- 升级后重载一次插件，新规则与新动作在下一模型步骤生效，无需重启 DSH。

## 测试

在 `collab-notes` 目录运行 `npm test` 或 `node test/run-tests.mjs`；1.6.2 共 14 项通过。测试只在系统临时目录创建隔离夹具并在结束时清理，不修改当前工作区。

## 许可证

[MIT 许可证](LICENSE) © 2026 zcr1169
