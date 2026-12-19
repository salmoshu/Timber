<p align="center">
  <img src="resources/logo.svg" alt="Timber" width="88" height="88">
</p>

# Timber

**读懂一个项目，也看清它是怎么变成现在这样的。**

Timber 是一款 Windows 和 macOS 桌面工具，把代码与文档编辑、交互架构图和 Git 历史接在一起。接手陌生仓库时，可以先沿着结构找到入口，再跳到对应源码和文档。回顾改动时，可以从提交一路看到文件差异、架构影响和已记录的 AI 会话。

[下载 Timber](https://github.com/salmoshu/Timber/releases/latest) · [开始使用](#开始使用) · [开源致谢](#开源致谢)

[![发布版本](https://img.shields.io/github/v/release/salmoshu/Timber?style=flat-square)](https://github.com/salmoshu/Timber/releases)
[![MIT 许可](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

![Timber 探索工作区。中间是固定 Git 版本的架构图，右侧是从图谱节点查到的源码证据。](docs/screenshot-main.png)

*截图使用同一个 Timber 示例项目。*

## 开始使用

1. 在[发布页](https://github.com/salmoshu/Timber/releases)下载与你的系统匹配的安装包。Windows x64 选 `Timber-Setup-*.exe`。macOS 选 Apple Silicon（`arm64`）或 Intel（`x64`）的 `.dmg`，打开后把 Timber 拖到「应用程序」。
2. 启动后点左侧「新建项目」，选择一个本地文件夹。也可以接入 WSL、SSH 或其他受支持的远程项目。在 Windows 上，只想读写一份 Markdown 时，可用「打开方式 → Timber」。
3. 用顶栏切换「资源 / 探索 / 历史」。普通文件夹就能阅读和看架构。Git 历史和知识库需要 Git 仓库，建库还需要已有提交。

不配置 AI 也能阅读与编辑、查看架构和历史，以及仅用关键词检索知识库。

Timber 默认在启动时检查更新，发现新版本就提示。Windows 可以在后台下载，macOS 提供与本机芯片匹配的 DMG。「设置 → 版本更新」可关闭启动检查或手动检查。

## 探索 · 从结构找到原文

想知道一个功能从哪里进、会经过哪些模块，先看「架构图」或「UA 图谱」。同一工作区还可以看版本对比和架构分析。架构图与 UA 图谱都跟随 Timber 的外观设置，也都可以全屏查看。右侧 AI 对话可解释项目、调整架构或生成业务图。

本地和已连接的远程项目都可以在「UA 图谱」查看当前工作区。结构图在项目所在机器上生成，也可直接读取已有的 `.ua/` 或 `.understand-anything/` 图谱，无需安装 Understand-Anything 或提交图谱。源码有变化时，标题栏会突出「代码已更改 · 重新分析结构图」。业务图仍可从 AI 侧栏单独创建或更新。

「源码图」始终可以单独查看。新建的命名架构图是空白画布，直到 AI 生成第一版并保存。

![UA 图谱。工具收进右上角菜单，图谱侧栏可收起。](docs/timber-ua.png)

需要核对实现时，切到右栏「知识库」。在「管理知识库」里选一个或多个 Git 项目建库，再输入文件名、函数名或问题。用「仅检索」直接看命中片段，用「问知识库」生成带引用的回答。点击引用能打开对应提交的原文。图上选中节点后也可点「查知识库」，把节点带入检索。

**工作区和知识库快照分开。** 工作区预览可能包含未提交的改动。知识库在建库时固定各项目当前提交，更新时读取原分支最新可用的提交。它不收录未提交改动，也不会替你拉取或切换分支。

## 资源 · 在同一处读和写

从文件树打开文档和代码。目录按需加载，关闭文档过滤即可浏览源码、配置和无扩展名文件。右键资源标签或最近打开的文件，选择「在文件树中显示」，即可展开路径并定位文件。

支持预览的文件默认打开预览。可以在预览和源码间切换，Markdown 在编辑后自动保存，其他文本用保存按钮或 `Ctrl/Cmd+S` 写回。位图和 Excel 只读。进入专注模式后，按 `Esc` 或点击右上角的退出图标恢复标题栏和侧栏。

右键 HTML 文件可选择「在默认应用中打开」。本地工作区使用磁盘文件，未保存的编辑请先保存。远程文件和历史快照使用 Timber 提供的网址，浏览器加载图片、样式等资源时，请保持应用和对应的连接打开。

在工作区的文件树、最近文件或标签页中，右键受支持的脚本并选择「执行脚本」。确认文件、解释器和工作目录后，Timber 会在项目所在的本机、WSL 或远程环境中运行，并在下方显示输出和停止按钮。未保存的修改需先确认「保存并执行」。请仅运行可信脚本，项目所在环境需已安装对应解释器。Git 历史快照保持只读。

目录项目可打开终端。新建和重启终端时从项目根目录开始，切换项目后会显示各自的会话。断开远程连接或移除项目会关闭相关终端，操作前请先处理仍在运行的命令。直连远程服务时需使用支持终端的 `timberd`。

在 Markdown 中写 `[[#章节名|显示文字]]` 即可跳到同一篇文档的章节。悬停网页链接可编辑链接或切换标题、卡片和预览视图。右键表格选区能单独为选中单元格着色。粘贴或拖入的图片和文档分别保存在当前 Markdown 旁的 `./resources/imgs/` 与 `./resources/docs/`。

Markdown 支持所见即所得、源码、表格、公式、Mermaid、批注和 A4 分页。可导出 HTML、PDF、Word 或长图。代码编辑器默认提供本地符号跳转、引用与补全，覆盖 Go、Rust、Python、C/C++、JS/TS、React、Vue、Svelte、Astro 等常用语言和框架。JS/TS 与 C/C++ 随应用提供语义服务。Go、Rust、Python 可在「设置 → 工具与集成」查看可选语义语言服务。 [Markdown 写作指南](docs/markdown-writing.md)

![资源工作区。中间正在阅读 Timber 接手指南，右侧显示项目文档和目录。](docs/timber-resources.png)

## 历史 · 从一次改动追到来龙去脉

用「提交详情」看哪些文件改了什么，按分支、标签、作者或提交信息缩小范围。标题区直接显示架构影响和「查看架构对比」，无需滚过说明区。也可以从「分支图」和「活动概览」理解一段时间里的变化。

浏览提交时，同路径的历史标签和工作区标签各自保留。历史快照为只读，重命名或删除工作区文件不影响历史标签。单个历史资源预览上限为 256 MiB，可编辑文本上限为 8 MiB。

在「历史 → AI 会话 → 配置 Entire」或「设置 → 工具与集成」安装或启用 Entire。Codex 钩子可以在 Timber 内预览并确认信任。Kimi Code 2.x 支持采集提问和回复，桥接程序只采集已启用的仓库。配置后重启对应的 CLI 并开始新会话，正常提交文件改动后就能在历史里查看关联会话。Timber 新配置的项目默认不自动上传会话。 [Entire CLI](https://github.com/entireio/cli)

![历史工作区。右侧是 Timber 的提交时间线，中间展示选中提交及其文件差异。](docs/timber-history.png)

## 使用 AI（可选）

在「设置 → AI」配置 Codex CLI、Kimi Code 或兼容 API。在架构、业务图和知识库对话的下拉菜单里，可以直接选服务商报告的模型。「设置 → AI → 模型列表」可隐藏不常用的模型。如果服务商没有返回某个可用模型，也可以添加它的 ID。

在架构与业务图对话中切换服务商会保留当前会话。交接会带上最早目标、近期问答和任务结果，并标明来源，不迁移上个后端的内部会话或工具状态。 [T3 Code 可移植交接设计](https://github.com/pingdotgg/t3code/blob/main/docs/user/portable-handoffs.md)

知识库可单独选择模型。选择「问知识库」才会将问题和检索片段交给所选后端，同一快照内可以继续追问。内置 Humanizer 写作技能可选，只影响回答措辞，不改写源文件和引用。

## 项目数据存在哪里

批注、保存的架构图和工作区 UA 输出集中在项目根目录的 `.timber/`。旧版 Timber 保存的架构图和 UA 结果会在读取时迁移。对 Git 项目，Timber 使用本机的 Git 排除规则，不修改项目的 `.gitignore`。外部 `.ua` 文件与 Entire 的 Git 记录保留原位，应用级的设置、凭据和跨项目知识库仍放在用户资料目录。

### 未保存的草稿

Timber 在本机用户资料目录的 IndexedDB 中按项目保存工作区和草稿。退出时，尚未写完的备份会暂存到本机 `localStorage`。升级时会迁移旧版工作区。重启后，点击「已恢复 … 份草稿」可以打开或复制草稿，远程项目离线时也可以复制。恢复的 Markdown 要等你继续编辑或主动保存才会写回文件。

如果文件同时被外部程序修改，Timber 会报告保存冲突并保留草稿。请先复制需要保留的内容，再刷新文档、合并修改并保存。若备份失败导致退出暂停，可先保存文件或释放存储空间后重试。强制结束进程或清空应用数据仍可能丢失尚未写入的编辑。

从列表移除项目或远程连接时，若有未保存内容，可选择保存后移除、放弃修改并移除或取消。批量保存会逐个写入文件，遇到失败立即停止，已成功的文件保持保存状态。断开远程连接会保留草稿，移除并放弃修改则会清除对应的本机草稿。两者都保留项目磁盘文件。

## 开源致谢

Timber 复用了这些项目的组件，也从很多工具的交互和使用方式中受益。感谢维护者和贡献者。

- **架构浏览**使用 [Archify](https://github.com/tt-a1i/archify) 渲染交互架构图和版本对比，UA 图谱内置 [Understand Anything](https://github.com/Egonex-AI/Understand-Anything) 的查看器。 [Archify 许可证](vendor/archify/LICENSE) · [素材声明](vendor/archify/THIRD_PARTY_NOTICES.md) · [UA 查看器来源与适配](vendor/understand-anything-viewer/UPSTREAM.md)
- **文档与代码阅读**内置 [MarkText / Muya](https://github.com/marktext/marktext) 的 Markdown 编辑引擎，使用 [CodeMirror 5](https://github.com/codemirror/codemirror5) 和 [Monaco Editor](https://github.com/microsoft/monaco-editor) 提供源码编辑体验，以 [Mermaid](https://github.com/mermaid-js/mermaid) 渲染图表，[clangd](https://clangd.llvm.org/) 支持 C/C++ 代码导航。字体选择和编辑器设置也参考了 MarkText。 [Muya 来源、许可与本地改动](vendor/marktext-muya/UPSTREAM.md)
- **知识库写作技能**内置 [Humanizer-zh](https://github.com/op7418/Humanizer-zh) 和 [Humanizer](https://github.com/blader/humanizer) 的写作规则，可按需选择。 [技能来源与许可](sidecar/knowledge-skills/NOTICE.md)
- **可选集成**内置 Entire 会话阅读，可在应用内安装官方 [Entire CLI](https://github.com/entireio/cli) 用于采集。
- **调研参考**在整仓导览、逐步讲解和改动归因上参考了 [DeepWiki-Open](https://github.com/AsyncFuncAI/deepwiki-open)、[CodeTour](https://github.com/microsoft/codetour) 与 [git-ai](https://github.com/git-ai-project/git-ai) 的做法。这些项目没有内置到 Timber。

Timber 本体采用 [MIT 许可证](LICENSE)。内置组件、字体和其他素材沿用各自的许可证及版权声明。
