# Artisan 0.5.0 (`@local/dsh-artisan`)

针对 DeepSeek Harness 桌面版 `0.3.0-rc.5` 与 DeepSeek V4.1 Flash（`1017 / 1214`）定制的 **零代理原生拦截 + 仿 Claude Code 精工编码模式** 插件。

## 核心特性

1. **零代理原生架构 + 99.6% Step-2 KV Cache 命中**
   - 直接使用你在界面选中的真实模型路由（不注册任何虚拟 Provider 分组），无 `INVALID_CATALOG`、无“未配置”、不丢失跨步 `reasoning_content` 思维链。
   - 编码与创建任务在多步工具循环中保持请求前缀 100% 稳定，Step 1 预热后 Step 2 起直接命中 >99% Prefix KV Cache。

2. **反内耗精工推理（既快又不掉质量）**
   - **闲聊 / 纯概念问答**：自动临时切 `off` 并剥离工具定义，极速响应；回合结束后自动恢复你在界面选的高推理档位。
   - **编码 / 架构 / UI 与 SVG 动画创作**：严禁“火柴人 / 简单起见”偷懒简写，要求闭合贝塞尔解剖造型、明确几何锚点与触地相切校验，同时剔除 `<think>` 反复自我推翻空转和 `todo_write` 单独占步的双倍思考开销。

3. **全参数开放可调（拒绝硬编码）**
   - `temperature`、`contextWindow`、`maxInputChars` 默认全部跟随你在 DSH 模型设置中的配置（不强制写死 `0.6` 或固定窗口）。
   - 支持 DSH 设置面板可视化表单与聊天框斜杠命令 **`/artisan`** 实时调节：
     - `/artisan` —— 查看当前生效配置
     - `/artisan temp 0.6` 或 `/artisan temp default` —— 设置采样温度或恢复跟随模型默认
     - `/artisan coding-effort <auto|low|medium|high|xhigh|max>` —— 调整编码推理强度
     - `/artisan effort <auto|manual>` —— 开启/关闭闲聊自动降档
     - `/artisan chat-tools <on|off>` —— 开启/关闭纯闲聊剥离工具
     - `/artisan max-chars <0|整数>` —— 开启/关闭字符裁剪阈值
     - `/artisan reset` —— 一键恢复默认

## 可选环境变量

| 环境变量 | 默认值与说明 |
|---|---|
| `DSH_ARTISAN_TEMPERATURE` | 默认不设（跟随模型默认）。可设 `0.6` 等 `0..2` 数值 |
| `DSH_ARTISAN_CODING_EFFORT` | 默认不设（跟随界面高档位）。可设 `medium`、`high` 等 |
| `DSH_ARTISAN_AUTO_EFFORT` | 默认 `1`（闲聊自动切 `off`，回合结束恢复）；设 `0` 关闭 |
| `DSH_ARTISAN_STRIP_CHAT_TOOLS` | 默认 `1`（纯闲聊剥离工具定义）；设 `0` 关闭 |
| `DSH_ARTISAN_CHARS` | 默认 `0`（不裁剪字符）；设 `>= 2048` 整数开启超长工具输出折叠 |
| `DSH_ARTISAN_METRICS` | 默认 `1`，在日志输出耗时与 `cacheHitPct` 缓存命中率 |

## 开发测试

```powershell
node --test
```
