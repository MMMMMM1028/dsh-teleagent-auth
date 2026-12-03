# v0.7.1

非官方实验性 TeleAgent → DSH 集成，双平台（macOS / Windows）。

- 修复 TUI 等无客户端连接服务的 profile 无法激活插件的问题：移除 `connection` 服务依赖（插件中本就只有一处可选使用，缺服务回退 403），插件现在可在 TUI profile 正常加载。
- 模型目录动态读取 TA 下发缓存 `model-catalog.json`，新模型（如 frontier 组的 `xing4.1-preview`）自动出现。
- 各模型限额按目录走：`xing4.1-preview` 上下文 1M / 输出 128K，`chat-*` 400K / 64K。
- 上下文长度「自动（跟随目录）」档（默认）；macOS / Windows 双端真机验证。
- 开发环境自动化测试 65/65 通过。

## Windows 安装

下载本 Release 附件 `local-dsh-teleagent-auth-0.7.1.tgz`。在 Windows 的 DSH 中提供文件完整路径，请 DSH 使用插件管理器安装；按提示重启后，在 设置 → TeleAgent 连接 中显式导入本机已登录的 TeleAgent 账号。

要求：DSH `^0.2.2-rc.5`，TeleAgent 3.1.1 或更新版本。没有附带任何账号授权记录；初次连接必须使用自己的账号。原生图片输入、结构化输出及自动续期不支持。

SHA256 (`local-dsh-teleagent-auth-0.7.1.tgz`):
`ce21818f7e740f85ea6f47688794417ef986ebb51722d272e0aeb74c0913363d`