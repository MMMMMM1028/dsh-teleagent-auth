# TeleAgent 云端直连协议验证

## 客户端接口

`createCloudClient({ authProvider, metadataProvider?, fetchImpl? })` 返回：

> 传输默认走 `httpsFetch`（node:https 直连实现，绕过 DSH Host 可能安装的 undici 全局代理 dispatcher——该代理会以 403 `bili_resign_unavailable` 拒绝非 LLM 网关流量）。`fetchImpl` 仍可注入用于测试。

- `complete(options)`：标准 OpenAI `ChatCompletion`，自动解包上游 `data`。
- `stream(options)`：异步可迭代标准 OpenAI `ChatCompletionChunk`，保留 `role`、`tool_calls`、`finish_reason` 与 usage-only 事件。

支持 `tools`、`toolChoice`、`maxTokens`、`temperature`、`stop`（也兼容对应 snake_case 名称）。模型限于 `chat-flash`、`chat-pro`、`chat-flagship`。

## 安全与协议约束

- 固定 HTTPS 端点，`redirect: error`，不重试。
- 每次请求序列化为实际 `Buffer` 后再对相同字节签名。
- 默认 `readCloudMetadata()` 只读取已安装 TeleAgent 3.1.1 ASAR 的版本和 NewApi 路由 key；调用方不得记录返回值。
- `CloudError` 只携带本地固定消息以及经过限制的 `code` / `status`，不回显上游正文或 headers。
- SSE 支持 UTF-8 跨 chunk、CRLF、多个 data 事件、`[DONE]`、usage-only；异常断流且无 finish/DONE 时失败；abort 和 finally 释放 reader。

## 自动化验证

使用 fake fetch 覆盖：精确请求字节签名、选项映射、data 解包、角色与工具调用保留、错误脱敏、HTTP 200 业务错误、SSE 分块/UTF-8/usage、断流、abort 和资源清理。

运行（使用 DSH 自带 Electron Node）：

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DSH NEXT.app/Contents/MacOS/DSH NEXT" --test dsh-teleagent-auth/cloud-client.test.mjs
```

## 有界真实探针

仅显式 `--run` 才读取本地凭据并执行 4 个请求：真实 SSE、多轮、工具调用、工具结果后的最终正文。工具是本地固定 `echo_probe`，无 shell、网络或文件副作用；每个请求 `max_tokens=1024`，单请求 120 秒上限。

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DSH NEXT.app/Contents/MacOS/DSH NEXT" dsh-teleagent-auth/protocol-probe.mjs --run
```

输出仅含结构化成功状态、chunk/时延、finish 与 token 计数；不输出凭据、路由 key、原始 headers、回复 id、思考或回复正文。Keychain 未授权时准确失败，不绕过或自动批准。
