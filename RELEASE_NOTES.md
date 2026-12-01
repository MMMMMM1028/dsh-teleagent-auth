# v0.7.0

非官方实验性 TeleAgent → DSH 集成，双平台（macOS / Windows），**模型目录动态化**。

- 模型目录改为读取 TA 下发缓存 `model-catalog.json`：TA 新模型（如 frontier 组的 `xing4.1-preview`）自动出现，无需插件发版；目录不可读时回退三模型快照。
- 各模型限额按目录动态配置：`xing4.1-preview` 上下文 1M / 输出 128K，`chat-*` 400K / 64K。
- 上下文长度新增「自动（跟随目录）」档（默认）：每模型用目录自身限额；显式档位仍优先于目录。
- Windows 继续支持（DPAPI / AES-256-GCM 凭据导入、appDir 非标准安装位置）；macOS / Windows 双端真机验证。
- 开发环境自动化测试 65/65 通过。

## Windows 安装

下载本 Release 附件 `local-dsh-teleagent-auth-0.7.0.tgz`。在 Windows 的 DSH 中提供文件完整路径，请 DSH 使用插件管理器安装；按提示重启后，在 设置 → TeleAgent 连接 中显式导入本机已登录的 TeleAgent 账号。

要求：DSH `^0.2.2-rc.5`，TeleAgent 3.1.1 或更新版本。没有附带任何账号授权记录；初次连接必须使用自己的账号。原生图片输入、结构化输出及自动续期不支持。

SHA256 (`local-dsh-teleagent-auth-0.7.0.tgz`):
`80c0131e8bd6b8a50dea3edcc4b8765b44de8d40f48da4bfb1bf8274038ba84b`