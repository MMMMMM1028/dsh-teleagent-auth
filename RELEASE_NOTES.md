# v0.5.0

非官方实验性 TeleAgent → DSH 集成，支持 macOS / Windows。

- 五档上下文预算：200K / 400K / 600K / 800K / 1M，设置面板显式保存。
- 修复默认 metadata provider 校验导致无法连接的问题。
- 保留 Windows DPAPI / AES-256-GCM 凭据导入与 appDir 非标准安装位置支持。
- 输出默认预算 65536 tokens；上下文档位不是服务端容量保证。
- 开发环境自动化测试 61/61 通过；本次界面已由用户确认可用。

## Windows 安装

下载本 Release 附件 `local-dsh-teleagent-auth-0.5.0.tgz`。在 Windows 的 DSH 中提供文件完整路径，请 DSH 使用插件管理器安装；按提示重启后，在 设置 → TeleAgent 连接 中显式导入本机已登录的 TeleAgent 账号。

要求：DSH `^0.2.2-rc.5`，TeleAgent 3.1.1 或更新版本。没有附带任何账号授权记录；初次连接必须使用自己的账号。原生图片输入、结构化输出及自动续期不支持。

SHA256 (`local-dsh-teleagent-auth-0.5.0.tgz`):
`8dc8e18bf609ce2c772a634a39b2787d7cfa0691d887a26af089e882af93bddd`
