# 桌面界面更新

## 运行方式

桌面端在编译时固定 Ed25519 公钥、通道和客户端版本。没有公钥的构建继续使用内置界面。桌面端只接受签名有效、通道和版本完全匹配、序号更高的资源包。签名包内包含具有桌面权限的代码，只有受信任的发布机器可以持有私钥。不要把密钥放进仓库、日志、安装包或 GitHub 资产。

本地预览版在启动后约 16 秒检查一次，之后每 10 分钟检查一次。只读本机发布目录里的小型版本文件。编译时配置了 HTTPS 来源的版本可在本地文件不存在时获取远程资源。界面包整体通过验签才会存入本地缓存。

窗口失焦且连续 90 秒无输入时尝试切换。检测到终端、内置浏览器、非空文本框、附件或对话框会推迟切换。连续发布的版本按最新序号合并。仅有一个样式文件变化、其他资源和页面结构一致时，可在已安装的界面包之间直接替换样式。首次从内置界面切换以及脚本变化时会重新加载页面。当前路由、节点和工作区沿用原有存储，聊天滚动位置按会话和消息 ID 恢复。页面重载会清空内存里的历史缓存。

新页面必须在 30 秒内渲染主界面并确认对应序号，否则恢复上一次确认的界面或内置版本。试用时进程意外退出也不会把未确认的资源设为默认。已失败的序号不会自动重试，修好后发布新序号。磁盘上的 current、previous 和 attempted 分别记录当前版本、上一个版本和尝试过的最高序号。

## Agent 发布

本地 Mac 普通版的默认目标为应用数据目录下的 ui 子目录。Personal 或 Windows 请显式设置 CROSSAGENTS_UI_DIR。首次在受信任的发布机上执行一次初始化，已有密钥时只需读取公钥。

```sh
node apps/gui/scripts/ui-release.mjs init
export CROSSAGENTS_UI_PUBKEY=$(node apps/gui/scripts/ui-release.mjs pin)
export CROSSAGENTS_UI_CHANNEL=preview
```

用相同公钥和通道构建一次桌面壳，之后只改前端时运行以下流水线。脚本执行类型检查、前端测试、打包测试、签名测试、生产构建、签名和验证。先原子写入资源包，再更新版本文件。发布时不要同时编辑源文件。不要在未经审查的分支运行带密钥的流程。

```sh
crossagents exec --resource "build=$PWD/target" -- bash apps/gui/scripts/publish-ui.sh
```

如果修改了 Rust、原生桥接接口、资源协议或签名公钥，先更新客户端版本和桌面壳。切勿把只支持新接口的前端推送到旧版本通道。构建桌面壳时使用标准 Tauri 打包流程并保留公钥环境变量。CROSSAGENTS_UI_KEY 可以覆盖发布机私钥文件路径，默认值为用户配置目录 .config/crossagents/ui-ed25519.pem。

GitHub 通道必须显式传 --github。发布机需要已配置 gh 且提交已推送。给桌面壳设置 CROSSAGENTS_UI_FEED 为该版本对应的 GitHub release 下载目录，例如 https://github.com/cake0606/CrossAgents/releases/download/ui-preview-0.3.41 。通道可以是 preview 或 stable。界面包使用独立标签且不会覆盖桌面端 latest。公共发布前复核目标、签名者和资产内容。

## 节点与桌面壳

远程模式开启本机共享时，桌面端通过匿名管道启动独立后台进程。它持有配置目录内的独占文件锁，自己管理隧道和节点。窗口退出后仍能执行任务。重新打开窗口时复用同一个进程。在连接设置里关闭共享、切换到本机或取消配对会让后台进程停止，此操作可能中断任务。机器重启后需打开客户端一次。更新原生节点程序后，空闲时关闭再打开共享即可切换进程。

本机验证可执行以下命令。节点测试使用临时目录、模拟 CLI 和回环 HTTP 服务，不连接真实账号。

```sh
crossagents exec --resource "build=$PWD/target" -- cargo test --manifest-path apps/gui/src-tauri/Cargo.toml --release --features bundled-hub --locked
crossagents exec --resource "build=$PWD/target" -- python3 apps/gui/scripts/test-node-service.py apps/gui/src-tauri/target/release/crossagents-tauri
```
