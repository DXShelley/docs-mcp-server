# Spec Delta

## Purpose

为启用 GitHub 采集回退的公开文档任务提供以文档库版本为单位的完整发布保证。用户在本机尝试、远程采集和索引期间仍能检索旧内容，只有新结果全部就绪后才看到替换后的内容，并且失败不会影响无关文档。

## ADDED Requirements

### Requirement: Published content remains available until a complete replacement is ready

对使用 GitHub 回退能力的替换与刷新任务，系统 SHALL 从本机首次尝试起保护已发布内容，采集、同步、向量化和索引期间 SHALL 保持其可检索。仅当新结果全部就绪时 SHALL 一次性发布指定库版本；任一步失败或取消 SHALL 保留旧内容，新建版本 SHALL 不暴露部分索引。

#### Scenario: The local attempt fails before fallback
- **WHEN** 已有版本的本机重采集处理若干页面后发生网络失败
- **THEN** 旧内容仍完整可检索，GitHub 采集开始前没有清空或逐页覆盖它

#### Scenario: Indexing fails near the end
- **WHEN** 新结果已采集完整，但最后一批向量化或索引失败
- **THEN** 新结果不发布，旧内容和来源设置保持可用

#### Scenario: Publication succeeds
- **WHEN** 目标库版本的新文档及其索引全部就绪并通过发布检查
- **THEN** 查询只能看到完整旧结果或完整新结果，不出现两者交替的中间状态
- **AND** 其他文档库及版本的内容保持不变

### Requirement: Publication requires complete and compatible collection results

系统 SHALL 以整个请求范围的库版本为交付单位，拒绝因采集失败缺页、内容损坏、请求不匹配或不兼容的结果。范围由原来源、页面和深度上限及包含排除设置确定；按这些设置正常结束 SHALL 不视为失败。已删除子页面 404、明确排除及正常不可处理资源 SHALL 不计为失败缺页；入口不存在和解析失败 SHALL 不被当成完整成功。

#### Scenario: An ignored child failure remains incomplete
- **WHEN** 子页面失败未达到现有中止阈值，采集进度已走到末尾
- **THEN** 系统仍拒绝发布该不完整结果，不以已采集页面数量代替完整性检查

#### Scenario: Deleted and excluded child pages do not prevent publication
- **WHEN** 所有范围内应采集页面均成功，只有子页面 404 或被设置排除的页面未纳入
- **THEN** 结果可通过完整性检查，删除和排除在成功发布后生效

#### Scenario: A configured page limit is reached normally
- **WHEN** 按用户原设置达到页面或深度上限，且已处理范围内没有终局采集失败
- **THEN** 该结果可发布，不要求抓取整个网站

#### Scenario: A mismatched artifact is delivered
- **WHEN** 产物属于其他请求、库版本或采集设置，或完整性与兼容性校验不通过
- **THEN** 系统拒绝导入并报告具体原因，旧版本保持不变

### Requirement: Recovery and late deliveries cannot publish twice or overwrite newer work

系统 SHALL 保证同一采集结果恢复导入不产生重复文档，取消、删除、被新任务取代或失去执行权的任务 SHALL 不发布迟到结果。任务成功与目标版本更新 SHALL 保持一致；恢复时 SHALL 不把已经发布的结果再导入一次。

#### Scenario: The process exits immediately after publication
- **WHEN** 版本已成功发布，但进程在通知客户端前退出
- **THEN** 恢复后任务显示成功，文档不重复且不重新抓取

#### Scenario: Cancelled or superseded results arrive late
- **WHEN** 用户取消、删除该版本或用新请求取代旧任务后，旧远程运行完成
- **THEN** 旧结果不写入目标版本，不覆盖新任务结果，也不重新创建被删除的版本
