# Spec Delta

## ADDED Requirements

### Requirement: Web and MCP expose collection and import phases

Web UI 和 MCP SHALL 通过同一采集任务展示本机采集、等待 GitHub、远程采集、下载和导入以及最终完成或失败的阶段，并展示正在使用的远程尝试次数。既有任务状态与查询入口 SHALL 保持兼容，不要求实时终端日志；远程暂时无法查询时 SHALL 保留最后已知阶段并说明连接问题，不误报成功。

#### Scenario: A request moves from local failure to import
- **WHEN** 用户通过 Web UI 或 MCP 提交的请求经历本机失败、GitHub 排队、采集和本机导入
- **THEN** 两个入口可按原任务标识查询当前阶段及尝试次数

#### Scenario: A service restarts during remote collection
- **WHEN** 服务重启后继续跟踪已有 GitHub 运行
- **THEN** Web UI 和 MCP 可查询恢复后的同一任务和阶段，不必重新提交

### Requirement: Collection completion does not imply published search results

采集进度计数 SHALL 继续表示采集页面的处理情况。采集页面处理结束但结果尚未发布时，任务 SHALL 不报告完成，SHALL 明确仍处于下载或导入阶段；导入的进度 SHALL 与采集计数区分，不把 GitHub 已解析的页面称为部署机器上已可检索的页面。

#### Scenario: Collection reaches its denominator before indexing
- **WHEN** 远程采集已全部处理完成，本机尚未完成向量化和发布
- **THEN** 采集进度可显示结束，但任务仍为进行中且明确显示导入阶段

### Requirement: Failures expose actionable and sanitized details

任务查询 SHALL 提供可区分来源访问、认证、限流、解析、远程配置、远程执行、产物不可用、导入和索引失败的原因，并说明可执行的重试或配置操作。既有错误消息 SHALL 保留；凭据、认证请求头、文档正文和内部文件路径 SHALL 不进入对外任务错误或事件。

#### Scenario: An artifact expires after import failure
- **WHEN** 用户查询无法继续导入的任务且交付结果已过期
- **THEN** Web UI 和 MCP 明确说明需要重新采集，不能只显示通用网络失败

#### Scenario: A credential request fails
- **WHEN** GitHub 调用凭据权限不足或过期
- **THEN** 用户看到配置或权限错误及处理建议，响应和事件不包含凭据
