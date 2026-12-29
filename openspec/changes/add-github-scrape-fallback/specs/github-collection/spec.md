# Spec Delta

## Purpose

让用户通过现有 Web UI 和 MCP 采集部署机器无法访问的公开技术文档。该能力约束 GitHub 实际执行采集、结果自动交付及失败恢复的行为，使用户无需操作 GitHub 页面，也无需向 GitHub 提供 embedding 密钥。

## ADDED Requirements

### Requirement: Existing entry points automatically fall back for source access failures

配置完整后，系统 SHALL 通过现有 Web UI 和 MCP 接受公开、无需登录的 HTTP(S) 文档替换与刷新请求，先在部署机器尝试采集；终局来源错误为 DNS、连接失败、超时、公开页面 403 或反爬挑战时，SHALL 自动转用 GitHub runner 实际获取和解析整个目标库版本。用户 SHALL 无需重新提交或操作 GitHub Actions 页面。

#### Scenario: Local collection succeeds
- **WHEN** 部署机器能够按请求范围完整采集文档
- **THEN** 系统在部署机器完成索引和发布，不创建 GitHub 采集运行

#### Scenario: An entry or child page cannot be reached locally
- **WHEN** 本机采集在入口或范围内子页面遇到重试后仍存在的 DNS、连接、超时、公开页面 403 或反爬挑战
- **THEN** 同一请求自动转为 GitHub 采集整个目标库版本，不接续本机已采集的部分页面

### Requirement: Non-access failures do not trigger remote collection

系统 SHALL 区分来源访问失败和其他失败。入口 404、已识别的登录要求、429、解析失败、embedding 或索引失败、访问策略拒绝及用户取消 SHALL 不触发 GitHub。429 即使伴随反爬挑战也 SHALL 保持限流语义；同次采集中同时存在不可回退错误时，SHALL 报告该错误而非通过远程采集掩盖它。

#### Scenario: A forbidden page requires login
- **WHEN** 页面返回 403，且响应被识别为需要登录
- **THEN** 系统报告认证要求，不创建 GitHub 采集

#### Scenario: A challenged rate limit or downstream failure occurs
- **WHEN** 来源返回 429 和挑战信息，或解析、embedding、索引阶段失败
- **THEN** 系统报告对应错误，不把该失败转为 GitHub 采集

#### Scenario: Mixed child failures include a parse failure
- **WHEN** 一个子页面连接失败，另一个子页面解析失败
- **THEN** 系统报告采集不完整及解析原因，不自动创建 GitHub 运行

### Requirement: Remote collection returns content for local indexing

GitHub SHALL 获取并解析文档，交付整个目标库版本的文档内容、原始页面身份、内容来源和采集完整性信息；部署机器 SHALL 自动获取结果并沿用现有 embedding 配置完成向量化和索引。GitHub SHALL 不接收 embedding 密钥，临时产物地址 SHALL 不成为文档的检索来源。

#### Scenario: Remote content is imported automatically
- **WHEN** GitHub 完整采集成功且结果通过校验
- **THEN** 部署机器自动取回文档并建立索引，查询保留原库名、版本和原始文档 URL
- **AND** GitHub 运行无需 embedding 凭据，也不请求部署机器代为抓取

### Requirement: Collection uses a single configured repository without forwarding source credentials

服务 SHALL 一次性配置一个受信任采集仓库和调用凭据，后续请求 SHALL 无需重复填写。凭据 SHALL 仅在服务端使用，并限制到采集所需权限。第一期 SHALL 不向 runner 转发来源认证头、Cookie、URL 用户凭据或部署机器私有文件；来源访问策略 SHALL 在远程执行中继续生效。

#### Scenario: Configuration or permission is unavailable
- **WHEN** 本机访问失败，但采集仓库未配置、Actions 未就绪或调用凭据无所需权限
- **THEN** 任务报告本机失败原因和可操作的配置错误，旧内容保持可用

#### Scenario: A source carries credentials or is forbidden by policy
- **WHEN** 请求携带来源认证信息，或来源及重定向被访问策略拒绝
- **THEN** 系统不将这些信息或请求发送到远程采集环境

### Requirement: Remote collection has bounded execution and retries

每次 GitHub 采集执行 SHALL 最长运行 60 分钟；可恢复的临时采集失败 SHALL 最多自动重试 1 次，明确不可恢复的错误 SHALL 直接失败。达到上限后 SHALL 显示原因并允许用户通过现有入口手动重试。排队、同步和本机索引时间 SHALL 不计入单次远程执行的 60 分钟承诺。

#### Scenario: A recoverable collection fails twice
- **WHEN** 第一次远程采集临时失败，自动重试仍失败
- **THEN** 系统不启动第三次自动采集，报告原因并允许手动重试

#### Scenario: A run exceeds its execution limit
- **WHEN** 一次远程执行达到 60 分钟仍未完成
- **THEN** 本次执行停止，任务按剩余重试预算处理，旧内容保持可用

#### Scenario: Delivery is interrupted after successful collection
- **WHEN** 采集成功后下载或本机 embedding 失败
- **THEN** 系统保留成功采集结果用于恢复导入，不将该失败消耗为新一次远程采集

### Requirement: Delivery artifacts remain reusable for seven days

成功采集产物 SHALL 作为临时交付结果保留 7 天，有效期内导入重试 SHALL 优先复用与请求匹配的结果。已过期、被删除或不再可用的结果 SHALL 明确报告需要重新采集，不报告成功，也不默默增加远程采集。产物 SHALL 不承担长期备份职责。

#### Scenario: Import is retried before expiration
- **WHEN** 导入失败后用户在产物有效期内重试同一库版本、来源和采集设置
- **THEN** 系统复用成功采集结果并重新进行所需本机索引，不重复抓取来源

#### Scenario: Delivery data has expired
- **WHEN** 恢复导入时产物已超过 7 天或被删除
- **THEN** 系统明确提示重新采集，用户通过现有入口确认新的采集请求后才启动它
