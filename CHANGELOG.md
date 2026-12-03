# 变更记录 / CHANGELOG

## 0.7.1（2026-12-03）

- inject 移除 connection 服务依赖：TUI 等无客户端连接服务的 profile 不再停在 PENDING，插件可正常激活
- connection 在插件中本就只有一处可选使用（ctx.connection?.requestRejection，缺服务回退 403），移除后桌面/Web 行为不变

## 0.7.0（2026-12-01）

- 各模型限额改为按 TA 下发目录动态配置：xing4.1-preview 上下文 1M / 输出 128K，其余 400K / 64K
- 上下文长度新增「自动（跟随目录）」档（默认）：每模型用目录自身限额；显式档位仍优先于目录
- 目录 context 值不再经过五档校验（1024000 不在五档内，按原值生效）
- adapter 模型解析改为目录优先、静态快照回退
- Windows 真机验证继续有效（17 项自检 + 端到端探针）

## 0.6.0（2026-12-01）

- 模型目录改为动态：读取 TA 下发缓存 `<数据目录>/users/<账号>/model-catalog.json`，TA 新模型（如 frontier 组的 xing4.1-preview）自动出现，无需插件发版
- 连接成功后刷新目录；目录不可读时回退三模型硬编码快照
- cloud-client 模型白名单改为可注入；修复 bodyFrom 缺 await 导致签名失败的回归（65 项测试捕获）

## 0.5.0（2026-11-25）

- Windows 支持完成：platform.mjs 集中平台差异（数据目录/asar 定位/打开应用/X-OS-Type）
- Windows 凭据解密：Local State 的 os_crypt.encrypted_key → DPAPI(CurrentUser) → AES-256-GCM v10
- 真机验证：17 项自检通过；端到端探针确认云端接受 X-OS-Type: Windows 的签名请求
- 新增插件 config `appDir`：非标准安装位置（如 D:\DevelopSoftware\Teleagent）指定安装根目录，优先于环境变量与标准路径
- 修复 files 白名单遗漏 bridge.mjs 的问题（此前发布的包无法加载）

## 0.4.0（2026-11-25）

- 贴图识别 pasteVision（默认关闭）：仅 teleagent-direct 路由拦截图片，调用 modlens CLI 转写为文字证据
- 并入原 @local/dsh-ta-autovision 功能并卸载该插件

## 0.3.0（2026-11-25）

- 直连模式：HTTPS 直连 TA 云端（不再启动 TA 引擎/CLI/本地网关）
- 签名算法逆向完成并逐字节验证（superagent-auth-v1 两轮 HMAC）
- 云端协议验证：SSE 流式、多轮、工具调用与续轮全部通过

## 0.2.0（2026-11-24）

- DSH bundle 外壳：设置面板、凭据生命周期、RPC 通道、Agent 工具
- 凭据导入：macOS 钥匙串 + Chromium v10 解密

## 0.1.0（2026-11-24）

- 原型：本地 loopback 桥接（已废弃，直连模式取代）
