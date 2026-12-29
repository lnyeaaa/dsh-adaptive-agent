# Adaptive Agent 0.4.0

针对 DeepSeek Harness 桌面版 `0.3.0-rc.5` 与自部署 `deepseek-v4.1-flash-1017 / 1214` 定制的 **零代理原生拦截 + 仿 Claude Code 工程规范** 插件。

## 0.4.0 核心改进（彻底根除代理 Provider 架构缺陷）

1. **彻底移除假 `dsh-adaptive` Provider，直接使用所选真实模型路由**
   - **不再出现重复模型分组、不再报 `INVALID_CATALOG`、不再显示“未配置”**：会话全程保持你在界面选择的真实 Provider 与模型，模型选择器无需任何 `selectable: false` 隐藏技巧即可干净显示。
   - **不再触发 `context compaction failed`**：100% 信任并跟随所选模型自身声明的 `contextWindow`（如 `409600`），不再硬编码 `40960`，也不会触发跨 Provider 切换压缩检查。
   - **完整保留跨步 `reasoning_content`（`replayState`）**：DSH 的 `LlmRuntime.forAdapter()` 会剥离跨 Adapter 转发时的 `replayState`。移除假代理后，多步工具调用全程归属原生 `pi-ai` 适配器，思维链签名跨步不断裂。

2. **第 2 步直接命中 Prefix KV Cache（解决“第 1、2 步不命中，第 3 步才命中”）**
   - 取消在 Step 1 动态改写用户消息又在 Step 2 撤回的做法；编码与项目任务在多步工具循环中保持 `system + tools + messages` 前缀 **100% 字节级一致**，Step 1 预热后 **Step 2 立即命中服务端 KV Cache**。
   - 提示词明确约束**并行批量工具调用**（一次请求同时发出多个独立 `glob`/`grep`/`read`），减少串行往返轮次。

3. **拒绝参数写死：支持 DSH 设置页实时表单 + `/adaptive` 斜杠命令随时调节**
   - **`temperature` 默认留空**（跟随模型/反代自身默认采样，不再写死 `0.6`）。
   - **`maxInputChars` 默认 `0`**（默认不做激进字符数裁剪，仅在显式配置时生效）。
   - **`contextWindow` 与多模态能力**：完全跟随你在 DSH 模型设置里的定义。

## 在线随时改参数（两种方式）

1. **聊天框直接输入 `/adaptive` 斜杠命令**（实时生效并自动持久化）：
   - `/adaptive` —— 查看当前所有生效参数
   - `/adaptive temp 0.6` —— 自定义采样温度为 `0.6`（`/adaptive temp default` 恢复跟随模型默认）
   - `/adaptive effort auto` 或 `/adaptive effort manual` —— 开启/关闭按任务自动切换推理档位
   - `/adaptive chat-tools on` 或 `/adaptive chat-tools off` —— 开启/关闭纯闲聊剥离工具加速
   - `/adaptive max-chars 0` —— 关闭字符裁剪（或填 `>= 2048` 的整数开启）
   - `/adaptive reset` —— 一键恢复全部默认
2. **DSH 设置面板**：插件已导出动态 `Config` Schema，可在 DSH 设置中直接可视化修改。

## 可选环境变量（未在面板/命令覆盖时作为兜底）

| 环境变量 | 默认值与说明 |
|---|---|
| `DSH_ADAPTIVE_TEMPERATURE` | 默认不设（跟随模型默认）。可设 `0.6` 等 `0..2` 数值 |
| `DSH_ADAPTIVE_AUTO_EFFORT` | 默认 `1`（闲聊切 `off`，编码使用所选高档位并自动恢复界面档位）；设 `0` 关闭 |
| `DSH_ADAPTIVE_STRIP_CHAT_TOOLS` | 默认 `1`（纯闲聊剥离工具定义加速首包）；设 `0` 关闭 |
| `DSH_ADAPTIVE_CHARS` | 默认 `0`（不裁剪字符）；设正整数时仅在超限时折叠旧工具输出 |
| `DSH_ADAPTIVE_METRICS` | 默认 `1`，在日志输出耗时与 `cacheHitPct` 缓存命中率 |

## 开发测试

```powershell
node --test
```
