# dsh-polish 1.6 · DSH 兼容性记录

对照对象是 npm 发布包的实现与类型，不以 Git 分支或升级指南推断首次失效版本。检查范围为 `0.2.1-rc.5` 到 `0.4.0-rc.2`，包括 23 个版本；清单中保留的更早 0.2 版本不是本轮复测对象。没有修改 DSH 核心。

| DSH 发布包 | 重点差异与处理 |
| --- | --- |
| `0.2.1-rc.5` | `system-prompt/assemble` 仍返回含 `tools` 的装配结果。保留旧版路径；不把 issue 中推断的首次失效版本当作能力开关。 |
| `0.2.2-alpha.2`、`alpha.3`、`rc.1` 至 `rc.5`，`0.2.3-alpha.1`、`alpha.2` | 原生工具由 `ResolvedToolSet.view(scope)` 和执行器生成。只在本次装配时映射已准入的描述，不增加工具。PTC 普通工具改写 SDK，执行器自己生成的外层 `run_code` 描述保持不变。 |
| `0.2.3-alpha.3`、`alpha.4` | `ToolStep` 固定本步声明；在 SDK 求值前恢复原始对象，避免影响按对象身份缓存的绑定。`alpha.4` 起最终压缩指令采用新的开头。 |
| `0.3.0-alpha.1`、`rc.1` 至 `rc.5` | 处理注册表根节点及 TypeScript SDK；模型目录优先使用 `remote.models.catalog()`，旧版回退 `remote.session.modelCatalog()`。 |
| `0.4.0-alpha.1` 至 `alpha.3`、`rc.1`、`rc.2` | 适配按工具分段的 Markdown SDK；会话历史使用 `events`，旧版回退 `page`；会话瘦身支持 `sessionData.create` + `agents.createFromData`。预设切换放在空闲维护期，不撤回运行中正在使用的工具。 |

## 关键验证点

- [工具提示与检查点 #1](https://github.com/SnifferCaptain/dsh-polish/issues/1)：核对模型装配结果和 SDK 正文，不用注册表里的原始描述判断是否生效。空描述、无匹配项、禁用模式、条件未准入的工具和工具参数均不应改变。多个改写目标之间的工具不能丢失。
- [自定义预设 #2](https://github.com/SnifferCaptain/dsh-polish/issues/2)：以当前挂载的预设为准，其次看会话选择，最后才看创建时的 header。动态列表、失效模板切回默认、完整 persona 的追加、PTC 整份替换和预览分桶均有回归测试。
- 上下文与模型：新版以本步 `modelSelection` 为准，不在请求准入之后重写模型或推理强度；溢出恢复兼容 `agent/request-error` 和 `agent/request-finish`。技能发现不完整时不把目录标为完整。
- 智能界面：只在成功结束的回合展示闭合且通过校验的块。表格提交使用原生用户消息队列，按卡片持久化去重；无法确认投递时不自动重发。

## 可复验范围

在源码目录安装构建依赖后运行 `npm run build:client`、`npm run check:client`、`npm test`。旧版维护者测试另用 `npm run test:local`。以下两项是可选的离线集成测试，不读取当前 profile。

1. `node test/runtime-prompts.js <prefix> ...`：每个 prefix 是独立 npm 目录，包含对应版本的 `@deepseek-ai/dsh-system-prompt`、`dsh-tools`、`dsh-llm` 和其匹配的 Cordis。0.2.2 还需同版 `dsh-tool-executor-ptc`，0.3 / 0.4 需 `dsh-tool-registry-ptc`。在 `0.2.1-rc.5`、`0.2.2-rc.5`、`0.3.0-rc.5`、`0.4.0-rc.2` 上运行真实装配器、PTC 渲染器和 `BlockAssembler`，共 10 组。0.2.2 原生执行器的 `describe` 用官方 `projectToolSchema` 适配。没有执行工具或请求模型。
2. `node test/intelligent-ui/runtime-compat.js <dir> ...`：每个可信版本目录包含对应 npm 包解压后的 `api-session-controller/lib/index.js` 和 `llm/lib/index.js`。23 版均运行发布代码中的消息工厂和两级 `prompt` 处理，最终 `agent.followup` 是模拟接收端。相同卡片提交两次只应收到一条用户消息。

## 边界与发版前实测

- 新版原生描述依赖 DSH 在一次同步装配中先求值变量、再按注册次序读取工具 provider、最后渲染 section 的顺序。升级 DSH 时应重跑真实装配测试。未在任何原生预设出现的 PTC 私有绑定不一定能自动列举；可按名称手动添加，保存的名字仍按 SDK 实际声明匹配。
- DSH 直接提交 `compact-checkpoint`。新摘要的前缀在 `<compacted-summary>` **内部**，不是固定开场白的替换。不会把本次压缩输入、分片指令或既有检查点当作改写目标。
- 离线测试不等于桌面端全量验收。发布前另用空白 profile 检查插件热加载、真实浏览器卡片尺寸与交互、通知权限、一次真实的表格发送、模式切换后首步请求及新会话的归档流程。不要在重要会话上验证写入和归档。
