# 文档阅读地图

本文是当前文档入口，不新增架构层级。判断已实现行为时，以当前主线代码与对应测试为依据；日期型设计和实施计划记录当时的决策，不代表所有内容已经实现或仍然有效。

## 当前维护的文档

1. [开发指南](development.md)：运行配置、测试选择、报告行为与本地交付。
2. [Base 总览](base/base.overview.设计文档.md)：当前 Chat / Capability → Base 的单向依赖边界、能力目录和实施状态。
3. [Base Usage](base/base.usage.设计文档.md)：统一用量账本、统计口径、采集与看板。当前 Base 包只包含 Usage，不意味着其他通用模块已完成迁移。

## 源码导航

- `packages/application/src/chat/`：Chat 会话编排、上下文构建与会话相关测试。
- `packages/application/src/capabilities/company-research/`：公司研究能力、行业研究入口、校验与能力测试。
- `packages/application/src/tools/`：应用层工具审计实现与测试。
- `packages/application/src/testing/`：Application 及跨包测试共享的数据库 helper 与 fixture。
- `packages/application/src/ports.ts`：Application 对外部运行时与能力适配器的端口定义。
- `packages/application/src/index.ts`：Application 公共导出入口；目录调整不改变其公共 API。
- `apps/desktop/src/worker/`：Worker 入口、装配、主进程传输、消息生命周期与用量运行时。
- `apps/desktop/src/worker/agent/`：Pi Agent 执行与运行时契约；`pi-runtime`、`pi-message-utils`、`pi-tool-results` 和 `finalization-prompts` 分别承载运行时适配、消息判定、工具结果处理和终局提示词，运行控制、运行时上下文与工具批次准入保持为独立模块。
- `apps/desktop/src/worker/chat/`：Chat agent 选择、消息映射、Chat 提示词、会话转录与每轮 checkpoint 收集。
- `apps/desktop/src/worker/capabilities/company-research/`：公司档案与公司研究能力、提示词、诊断和测试 helper。
- `apps/desktop/src/worker/tools/`：Pi 工具适配、工具运行时与安全活动投影。

Chat / Capability 职责边界：通用 Agent 优先复用 Pi 原生机制；Chat 拥有会话与工具授权，Capability 拥有业务流程、输出契约与产物。旧文中的阶段收口设计不再作为通用 Chat 循环契约，当前总体职责边界以 Base 总览为准。

Worker 的 `agent/` 是执行相关代码的目录归类，不表示已经与 Chat 契约解耦：本轮辅助模块拆分后，`pi-chat-agent` 仍实现 `ChatAgent`，并在原调用位置消费 Chat 提示词、恢复会话转录和发送 checkpoint。契约中立化与 Base.Agent 抽取仍属于后续独立工作，本轮不代表 Base.Agent 已完成。

## 历史决策与过程参考

`manual-tests/` 提供历史功能检查清单，使用时应核对当前实现。

常用背景：

正式工作目录与主线约定见[项目入口](../README.md)。临时 worktree、`.superpowers/` scratch 与可重建输出不属于当前文档入口；私人资料、应用数据与最新 release 的保留规则见开发指南。
