# 更新日志

日期为北京时间。

## 0.1.2（2026-12-17）

- 文章列表、搜索、下载、Markdown 和 CSV 同时提供长短链接。支持按需补齐缺失的长链接，兼容已有文章库。

## 0.1.1（2026-12-03）

升级：用新版的 `wechat-mp` 文件夹整个替换旧的。数据和登录都不用动。

- **随附便携 Node 的 Windows 发布包**：新增 `wechat-mp-v0.1.1-with-node-win-x64.zip`。它的 `runtime\` 文件夹里有 Node.js 官方发布的 `node.exe` 和 Node 的许可证，解压就能用：电脑上不用装 Node，也不需要管理员权限。不带 Node 的 `wechat-mp-v0.1.1.zip` 照旧发布。macOS / Linux 没有这样的包，仍要自己装 Node。
- **启动脚本先用随附的 Node**：`wxmp.cmd`（以及 Git Bash 下的 `wxmp`）先找 skill 目录里的 `runtime\node.exe`，没有再用系统里的 `node`；两个都没有时提示怎么装 Node，或者改用带 Node 的包。不想用随附的 Node，删掉 `runtime` 文件夹即可。
- **`wxmp doctor` 显示用的是哪个 Node**：随附的显示“随附的便携版（runtime\node.exe）”，否则显示 node 的完整路径。
- **链接被截断时的提示**：在 PowerShell 里用 `wxmp.cmd` 抓带 `&` 的链接会被截断，这时的提示原来让人改用 `node scripts/wxmp.mjs`；用随附的 Node 时改为提示 `.\runtime\node.exe scripts\wxmp.mjs`，因为这台电脑上可能没有 `node`。
- **打包**：`node scripts/package-release.mjs [输出目录] --with-node win-x64`（也可以是 `win-arm64`，出 `-with-node-win-arm64.zip`）。默认带上运行打包脚本的 Node 那个大版本里最新的 LTS 版（从 Node 官方的版本列表 `index.json` 里选），所以带的是那条线最新的安全修复，也可以用 `--node-version` 指定。默认从 `https://nodejs.org/dist` 下载，国内可以加 `--node-mirror https://npmmirror.com/mirrors/node`。下载的压缩包先按同一版本的 `SHASUMS256.txt` 核对 sha256，对不上就停下、不出包；`node.exe` 和 `LICENSE` 原样取出，`runtime\README.md` 记下版本、来源和 sha256。
- **测试**：新增 `tests/release.test.mjs`。用 cmd.exe 运行 `wxmp.cmd`，确认 PATH 里没有 node 时用随附的 Node；路径和参数里的空格、括号、`^`、中文原样传给 wxmp；退出码原样返回；删掉 `runtime` 后改用系统的 node；两个都没有时给出提示。再在本机模拟一个 Node 发布目录，确认默认选对版本、只放入校验通过的文件，校验不符、版本没列出、版本太旧时拒绝打包。

## 0.1.0（2026-11-26）

首个发布版本。

- 通过微信读书（只读）搜索公众号和文章、追踪一批公众号的新文章，把正文和图片下载成带文件头的 Markdown；视频、语音留下占位，表格尽量还原。
- 文章列表按群发次数翻页，一次群发有好几篇的号多页同步也不漏文；被风控打断或被 `--max-pages` 截断的扫描，下次接着补。
- 搜过的号、拉过的文章列表和下载状态都存在本地 SQLite 里，不重复请求；可以导出 CSV（UTF-8 BOM，Excel 直接打开）。
- 请求之间自动放慢；遇到人机验证、限流、登录失效或微信的验证页立刻停下，不重试。
- 开箱即用：除了 Node.js ≥ 22.13，不用安装任何东西。微信读书的登录和请求模块取自 weread-omni 0.1.2，正文转换（turndown）和登录二维码显示（qrcode-terminal）都随附在 `scripts/vendor/`。
- 已知限制见 SKILL.md，其中最重要的一条：文章列表只回到某个位置，更早的文章顺着列表往前追溯拿不到，只能用文章搜索逐篇找。
