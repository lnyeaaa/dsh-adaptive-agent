# Adaptive Agent 0.1.0

针对 DeepSeek Harness 桌面版 0.3.0-rc.5 的独立 Host 插件。一个新会话只选一次 Adaptive Agent。标准预设和旧插件保持原样。仅支持文本和 OpenAI Chat Completions 流式反代，无外部模型依赖。

## 在工作机部署

1. 解压 ZIP 到长期保留、可读的本地目录，如 D:\Tools\dsh-adaptive-agent。确认目录下直接包含 package.json 和 cordis.patch.yml。安装后 DSH 可能保留本地目录链接。
2. 完全退出 DSH（包括托盘）。在启动 DSH 的环境中设置下表参数。可通过 Windows 用户环境变量设置非敏感值，也可从同一 PowerShell 进程启动 DSH。认证使用工作环境批准的凭据注入方式。环境变量可能被子进程继承，请勿在共享终端打印、硬编码或提交密钥。
3. 在有插件管理工具的原有 DSH 会话中输入下面这句话，将路径换成实际目录。

> 请使用 plugin_manager，action 为 install_bundle，target 为 D:\Tools\dsh-adaptive-agent。检查 application、warnings、adaptive-provider 和 preset-adaptive 的激活状态，不修改其他插件。

4. 如果管理器明确提示 restart-required，重启 DSH。新建会话，选择 **Adaptive Agent**。不要在已开始的标准会话内切换。插件领取消息时会自动选取 dsh-adaptive 路由。标准会话中不要手动选取该专用 Provider。
5. 回退时先新建标准会话，使用 plugin_manager 的 list_bundles 确认 @local/dsh-adaptive-agent 的标识，再用 set_bundle 禁用或 remove_bundle 移除。旧 Adaptive 会话可能依赖此插件，保留目录便于恢复。

### 参数

| 环境变量 | 默认值与用途 |
|---|---|
| DSH_ADAPTIVE_URL | 必填，完整内网请求地址，包含 /v1/chat/completions 或实际路径。推荐 HTTPS，禁止重定向 |
| DSH_ADAPTIVE_KEY | 可选，Bearer 令牌本身。其他认证方式需适配 |
| DSH_ADAPTIVE_MODEL | deepseek-v4.1-flash-1017。升级时填写实际 1214 模型 ID 并重新验证协议 |
| DSH_ADAPTIVE_WINDOW | 32768 是假设值，请按实际上下文 token 上限调整 |
| DSH_ADAPTIVE_CHARS | 默认按窗口减输出额度估算输入字符预算，包含 JSON 和工具。不是精确分词。可单独设置整数 |
| DSH_ADAPTIVE_PROTOCOL | both 同时使用 thinking.type 和深度请求的 reasoning_effort=high。thinking 只发送开关。effort 只在深度请求发 high，普通请求省略字段，不能保证关闭推理 |
| DSH_ADAPTIVE_REQUIRED | 默认 1。反代不支持 tool_choice=required 时设 0，仍会拦截无证据回答 |
| DSH_ADAPTIVE_USAGE | 默认 1。反代拒绝 stream_options 时设 0 |
| DSH_ADAPTIVE_SAMPLING | 默认 1，发送 temperature 0.6、top_p 0.95。设 0 省略两项 |
| DSH_ADAPTIVE_REPLAY | 默认 1，携带本轮工具调用前的 reasoning_content。反代不接受时设 0 |
| DSH_ADAPTIVE_METRICS | 默认 1。在 Host 日志搜索 adaptive，设 0 关闭插件指标 |

启动示例（地址必须替换为实际内网地址，密钥由环境提供）

```powershell
$env:DSH_ADAPTIVE_URL = 'https://gateway.example.invalid/v1/chat/completions'
$env:DSH_ADAPTIVE_MODEL = 'deepseek-v4.1-flash-1017'
$env:DSH_ADAPTIVE_PROTOCOL = 'both'
& 'D:\software\DSH\DeepSeek Harness.exe'
```

## 验收

在同一会话测试以下流程。每个步骤看实际工具记录和 Host 日志。

1. 询问“Redis 为什么快”，应显示 task=chat，deep=false，toolCount=0。
2. 询问“我们项目的订单接口调用了哪个 Service”，应先查找并读取源文件。检查引用是否相关。
3. 追问“不对，你再看看”，应重新读取，旧结论不能直接放行。
4. 询问“深入分析这个方法的并发风险”，应请求 High。再问“你好”，应恢复无工具问答。
5. 在可回滚的样例项目测试小修改、编译、审批与取消。验证命令和实际退出码以 DSH 工具记录为准。

## 反代对照实验

可选，需 Node 24。在工作机本目录使用已配置的内网环境执行。每轮发送六次固定的“只回答 1+1 的结果。”，不发送会话、项目文件或工具。三轮共 18 次请求，按轮次轮换顺序。探针刻意覆盖协议选择以比较各组。

```powershell
node probe.js --run 3
```

default 不发推理字段，off 显式关闭，on 显式开启，low 和 high 同时传开关与对应强度，effort 只传 high。比较每组中位数，保留首轮观察冷启动。HTTP 400 时先核对网关字段支持。firstEventMs 是首个有效 JSON 事件，firstReasoningMs 是首个推理片段，firstTextMs 是正文首片段，firstToolMs 是首个工具片段，totalMs 是单次请求时长。时间从适配器发起 HTTP 前计起，不含 DSH 排队和前置组装。输入用量 inputTokens 不含缓存命中。缺失的时间或用量表示未观察到，不能推断为零。该测试只衡量最短问答，不能证明复杂代码能力或服务端实际档位。

## 边界与开发测试

- 规则路由无需额外 LLM 分类请求，可能误判。明确写出“我们项目”“重构”“继续”等意图可帮助识别。普通问答移除工具声明及无关旧任务，仍保留系统要求和项目指令。DSH 本身仍可能执行项目指令加载、标题生成等工作。
- 关联追问最多带入最近三轮摘要片段、根问题与文件路径提示，基于当前会话记录重建，不另建数据库。项目问答本轮必须成功 read，最多四个读取或搜索结果后停止强制查找。仅检查有非空读取结果，无法证明文件相关或结论正确。新建、显式执行任务例外。验证提示仅检查原生工具记录，不保证测试覆盖。超长工具结果裁剪中段，仍超预算则报错。
- 运行时跨轮推理字段、真实窗口、图形桌面安装、实际速度和质量需工作环境验证。插件自身不记录请求正文，DSH 自身可能保存会话和推理块。请选择获准使用的内部地址。
- 源码即运行文件，无需 npm install 或构建。Node 24 运行 node --test。本地 HTTP 测试只监听回环地址。原生联测要求 DSH_TEST_ROOT 指向能从 node_modules 加载同版本 Cordis、dsh-agent、dsh-llm 和 yaml 的独立测试目录，未设置时跳过该项。
