# DSH TeleAgent Direct Auth

> 非官方、实验性第三方集成，与 TeleAgent 或 DSH 官方无隶属关系。请遵守相关服务条款，使用自己的已授权账号；不保证私有云接口长期兼容。

## Windows 下载与安装

1. 安装支持 `dsh ^0.2.2-rc.5` 的 DSH，以及 TeleAgent 3.1.1 或更新版本，并在 Windows 本机登录 TeleAgent。
2. 在 [Releases](https://github.com/ww910231-hub/dsh-teleagent-auth/releases) 下载插件 `.tgz` 安装包；也可直接下载仓库内的 [v0.5.0 安装包](https://github.com/ww910231-hub/dsh-teleagent-auth/raw/refs/heads/main/downloads/local-dsh-teleagent-auth-0.5.0.tgz)。不需要 Git 或编译环境。
3. 在 Windows 的 DSH 对话中说“请安装这个本地插件包”，并提供下载后的 `.tgz` 完整路径，让 DSH 使用插件管理器安装。不要仅解压后复制进程序目录。
4. 安装后按 DSH 提示重启，进入“设置 → TeleAgent 连接”，由你点击连接，导入 Windows 本机的登录凭据。安装包不含发布者账号凭据。
5. 在同一面板可选择上下文长度 200K / 400K / 600K / 800K / 1M，点击保存；输出预算仍为 65536。

如果 TeleAgent 安装在非标准位置，请参考下方 `appDir` 配置。


把本机 TeleAgent 已登录账号显式导入 DSH，并通过 DSH 原生 LLM adapter 直接调用 TeleAgent 云端模型。

## 贴图识别（pasteVision）

插件自带 `pasteVision` 配置（默认 **false**，用方式①工具式识别即可）。开启后注册一个 `agent/pre-step` 拦截器，**只在 teleagent-direct 这一条路由**上生效：会话里带图片块时，请求发出前自动调用 modlens CLI 引擎（Gemini 快车道）把图片转写成结构化文字证据，TA 模型直接收到转写内容，无需调工具。其他任何 provider（Codex、DeepSeek、Gemini、GLM 等）不受影响。

- 需要 `@liustack/modlens` 已安装（本机 lab profile 已装）；未安装时插件会打日志提示、跳过该功能，不影响对话
- 预览/压缩测试见 `paste-vision.test.mjs`
- 开启方式：在 profile 用户层把 `teleagent-auth` 行的 config 覆盖为 `pasteVision: true`
- 日常建议保持 false：方式①（模型调 `modlens_read_image` 工具）零维护、可靠性 90%+；仅在贴图漏读频繁时再开启

## 工作方式

1. 用户在设置页点击“连接并导入当前账号”。
2. 插件读取当前账号目录，并按平台解密 TeleAgent 本地凭据：macOS 走钥匙串 `TeleAgent Safe Storage`，Windows 走 `Local State` 里的 DPAPI 封装密钥。
3. DSH 凭据服务保存授权记录 `teleagent-auth/account`。
4. 原生 provider `teleagent-direct` 对每次 HTTPS 请求生成 TeleAgent v1 云签名，直接访问 TeleAgent 云端；不启动 TeleAgent 引擎、CLI 或 localhost 网关。

导入后 TeleAgent 不必常驻运行。首次导入、TeleAgent 重新登录、凭据到期或撤销后，需要用户再次点击导入。插件不会代替用户登录，也不会由 Agent 自动批准系统凭据访问。

## 平台支持

| | macOS | Windows |
|---|---|---|
| 插件加载 | 已支持 | 已支持 |
| 数据目录 / 应用定位 | 已验证 | 已验证（2026-11-26 真机自检 17 项全通过） |
| 凭据导入 | 已验证 | **已真机验证**（DPAPI 32 字节密钥 → AES-256-GCM → 有效 JWT） |
| 云端直连与签名 | 已验证 | **已真机验证**（HTTP 200，正常计费，`X-OS-Type: Windows` 被接受） |

- 数据目录与 TeleAgent 自身规则一致：`TELEAI_TA_DEVICE_DATA_DIR` 优先，否则 `<用户主目录>/.local/share/TeleAgent`（Windows 同样如此，真机确认）。
- 应用路径自动探测；非标准安装有两种指定方式：插件 config `appDir`（推荐，见下方"非标准安装位置"），或环境变量 `TELEAGENT_APP_DIR`（注意 DSH Host 进程不继承你的 shell 环境，通常需要用前者）。
- TeleAgent 版本要求 3.1.1 及以上；运行时 chunk 按 `main-runtime-*.js` 通配定位（真机确认必要：Windows 与 macOS 的 chunk 哈希名不同）。
- Windows 凭据解密链路（`Local State` DPAPI → AES-256-GCM v10 → JWT）已在该平台真机端到端验证；云端已接受 `X-OS-Type: Windows` 的签名请求。
- `X-OS-Type` 按平台上报（macOS / Windows），与 TeleAgent 客户端行为一致。

### 非标准安装位置

TeleAgent 未装在标准路径时（例如 `D:\DevelopSoftware\Teleagent`），在 profile 用户层把 `teleagent-auth` 行的 config 加上 `appDir`：

```yaml
- id: teleagent-auth
  name: '@local/dsh-teleagent-auth'
  config:
    pasteVision: false
    appDir: 'D:\DevelopSoftware\Teleagent'
```

该值会注入凭据读取、元数据读取与应用启动三条路径，优先级高于环境变量和标准路径探测。

## 模型与能力

- provider：`teleagent-direct`
- 对 DSH 展示并逐一实测通过：`chat-pro`（TA「智能」，TA 默认档）、`chat-flagship`（TA「旗舰」）、`chat-flash`（TA「极速」）
- 真实协议验证：SSE 流式、多轮上下文、工具调用与工具结果续轮
- 不支持：图片输入、结构化输出

### 上下文长度（contextLength）

与 TA 客户端「设置 → 上下文长度」同构的档位配置，默认 `400000`（TA 出厂默认档）。可选值与 TA 完全一致的五档：

| 值 | 档位 |
|---|---|
| `200000` | 200K |
| `400000` | 400K（默认） |
| `600000` | 600K |
| `800000` | 800K |
| `1000000` | 1M |

- **作用范围**：设置 adapter 对 DSH 声明的 `contextWindow`，不进入本插件云端请求体；实际压缩策略由所用上下文管理组件决定，不保证与 TA 客户端相同，也不代表服务端容量保证。
- **输出上限不随档位变化**：`defaultMaxTokens` 固定 65536（依据本机 TA 缓存目录的 `limits.output`）；显式 caller 限制仍优先生效。
- 手写配置非法值回退默认 400K；面板保存只接受上述五档。
- **界面配置**：设置 → TeleAgent 连接 → 上下文长度，选择档位后点击保存。通过 DSH `configEditor` 保存，只更新本插件字段并保留其他配置；配置层不允许写入时会显示失败，不伪报成功。
- 也可手动配置 profile 用户层 `cordis.patch.yml`：

```yaml
- id: teleagent-auth
  name: '@local/dsh-teleagent-auth'
  config:
    pasteVision: false
    contextLength: 1000000
```

面板保存后 DSH 会重载插件；手动编辑后需重载插件或重启。新解析的模型信息使用新档位，不改变已发出的请求。

## 安全边界

- 不硬编码、不输出账号 token、TeleAgent 应用路由密钥、签名头或原始上游响应。
- 请求只发往固定 HTTPS 地址 `https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions`，禁止重定向，不自动重试。
- 每次请求都对最终原始请求体重新签名，并携带 DSH attribution headers。
- 状态页与 Agent 工具只返回脱敏账号、到期时间、模型和安全错误；Agent 只能查询、测试、断开，不能连接或导入。
- 授权记录交由 DSH credentials 服务保存；本插件不声称它在磁盘上另行加密。
- TeleAgent 云协议是私有接口，版本变化、账号策略或配额可能使插件失效。

## 生命周期与迁移

- 激活时只恢复此前由用户明确导入的 `teleagent-auth/account`，不会自动读取系统凭据存储。
- 断开会立即失效内存凭据并删除授权记录。
- 从旧 0.2.x 升级时，只清理本插件精确拥有的 `llm-pi-ai.providers.teleagent` loopback 配置与 `DSH_TELEAGENT_BRIDGE_API_KEY`；不改默认模型，不碰同名外部配置。

## 测试

```bash
node --test *.test.mjs
```

`protocol-probe.mjs` 是显式、受限的真实账号协议验证脚本，不在安装、激活或普通测试时运行。
