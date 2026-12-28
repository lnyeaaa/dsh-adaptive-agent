# Adaptive Agent 0.3.0

针对 DeepSeek Harness 桌面版 `0.3.0-rc.5` 与内部自部署 `deepseek-v4.1-flash-1017 / 1214`（40K 上下文、无视觉、需 `reasoning_effort` 开启深度推理）深度定制的 Claude Code 风格独立插件。

## 核心优化点（相比标准模式与 0.2.x）

1. **首包与上下文极致瘦身（解决首轮慢、多轮爆 40K 上下文）**
   - **精简工具集**：剔除标准模式中约 18 个高开销冗余工具（`subagent`、`workflow`、`agent-team`、`web`、`read_image`、重复的 `apply_patch` 等），仅保留 Claude Code 核心 7 工具（`read`、`write`、`edit`、`glob`、`grep`、`pwsh`/`bash`、`todo_write`、`ask_user_question`），每次请求立省数千输入 Token。
   - **闲聊 / 概念问答真零工具**：`task=chat` 时真正清空 `tools`、剥离 `runtime-context` 与历史重型代码工具记录、切换 `off` 档位并限制 `maxTokens=2048`。
   - **40K 真实窗口对齐与双层裁剪**：自动将 DSH 默认的 `1,000,000` 虚拟窗口修正为 `40960`（40K），激活 `compaction-basic`（75% 水位自动压缩）+ 紧凑型 `tool-result-pruner`（>4KB 自动留头尾裁中段）+ 请求前 40K 字符预算保护阀。
   - **100% 保护 Prefix KV Cache**：在同一编码任务的多步工具循环中保持 `system` 与 `tools` 前缀完全稳定，避免每步重新预填充。

2. **反转推理策略 + 仿 Claude Code 分步自检（解决代码质量退化与“鹈鹕链子飞了”）**
   - **编码与生成绝不误降级**：所有写代码、改代码、从零生成动画/HTML/SVG（如鹈鹕骑自行车）、修 Bug、架构分析、工具报错恢复，一律保持你所选的高推理档位（或自动启用 `high`/`xhigh`/`max`，**跳过低效的 `low` 档**），并默认注入 `temperature: 0.6`。
   - **Todo 分步与无视觉几何自检**：内置 `todo_write` 任务清单与无视觉空间坐标锚点约束（要求共享圆心/关节坐标变量并校验运动闭环），不再盲目“一把梭哈”。
   - **移除静默吞字 Bug**：取消 `0.2.1` 中把模型正文整段丢弃的 `hiddenText` 逻辑，改为首轮尾部轻量源码核对提示。

## 部署与模型配置建议

1. 插件源码目录：`D:\software\DSH\dsh-adaptive-agent`（已打包 `dsh-adaptive-agent-0.3.0.zip` / `local-dsh-adaptive-agent-0.3.0.tgz`）。
2. 新建会话时，模式选择 **Adaptive Agent**，模型选择你在 DSH 中配置好的内部模型。
3. **重要：检查 DSH 模型配置中的 `reasoningEfforts`**  
   确保你的内部模型在 DSH 模型配置中暴露了 `off` 与 `high`（或 `xhigh`/`max`），以便简单问答能切到 `off`，编码任务能稳定传出 `reasoning_effort`。若内网反代需要 DeepSeek 原生开关协议，可在该模型的 `compat` 中配置：
   ```yaml
   contextWindow: 40960
   reasoningEfforts:
     off: null
     high: high
   compat:
     thinkingFormat: deepseek # 若反代只认 reasoning_effort 则保持默认 openai
     requiresReasoningContentOnAssistantMessages: true
   ```

## 可选环境变量

| 环境变量 | 默认值与用途 |
|---|---|
| `DSH_ADAPTIVE_WINDOW` | 默认 `40960`（40K）。升级 `1214` 若窗口扩大可调大（如 `131072`） |
| `DSH_ADAPTIVE_TEMPERATURE` | 默认 `0.6`。设为 `off` 则跟随模型默认采样 |
| `DSH_ADAPTIVE_VISION` | 默认 `0`（针对砍视觉的 `1017` 强制纯文本）。`1214` 若恢复多模态可设 `1` |
| `DSH_ADAPTIVE_CHARS` | 默认按窗口自动计算单次请求输入字符上限，超出时自动折叠最旧工具输出 |
| `DSH_ADAPTIVE_METRICS` | 默认 `1`，在 Host 日志输出 `firstChunkMs`、`firstTextMs`、`effort`、`toolCount`、`chars` |

## 开发测试

Node 24 直接运行：

```powershell
node --test
```
