# Fork 整理与推送记录

本记录区分代码已推送、检查通过和可发布三个状态。机器可读结果见 [fork-integration-evidence.json](fork-integration-evidence.json)。

## 分支与历史

| 项目 | 当前状态 |
| --- | --- |
| 原始仓库 | `arabold/docs-mcp-server`，主分支 `main` |
| Fork | `DXShelley/docs-mcp-server`，远程名 `origin` |
| 上游基线 | `6fa95d34e865f467a540532154a98327ec832e81` |
| 自定义集成分支 | `dev_dxshelley`，包含上游基线、此前定制历史及验证后的自定义代码 |
| 自定义特性分支 | `feat/fork-refresh-integration`，已推送，包含上游基线、此前定制历史及刷新保护、任务进度改动 |
| 自定义代码提交 | `8037cde445dcf8ae8f13e4245e89e22565671d24` |
| 自定义代码合并提交 | `feecca60eb9d57cda7c9224dff481d7cd9d175f7`，代码树与已验证代码提交相同 |

同步前的未提交代码与文档保存在本地 stash `531f580278a2d7447c383fb258fb9d30b8a8bb7e`。原来的 `fix/collection-run-title`、`feat/github-scrape-fallback` 和 `main` 分支保留。上游、两个旧定制分支均为集成提交的祖先。合并没有冲突，没有重写共享历史。

项目 [AGENTS.md](../../AGENTS.md#git) 与 [CONTRIBUTING.md](../../CONTRIBUTING.md#fork-workflow) 记录 fork 流程。CI 检查 `dev_dxshelley` 及特性分支；`.gitattributes` 统一文本换行。`.cache/`、`.archify/`、`.ua/` 排除出版本管理，本地 stash 不随分支推送。

## 本机检查

Windows、Node.js `v24.19.0`，复用已有依赖；测试使用本地夹具和仓库的离线 embedding mock。

| 检查 | 结果 |
| --- | --- |
| `npm run build` | 通过 |
| `npm run lint` | 通过，425 个文件 |
| 删除 `.tsbuildinfo` 后执行 `npm run typecheck` | 通过 |
| `git diff --cached --check` | 通过 |
| 新增内容的密钥强特征扫描 | 0 个候选 |
| 完整 `npm test`，4 workers | 2136 通过、24 失败、12 跳过、3 todo，整体未通过 |

本轮完整测试中，`RefreshStore` 21 项、`JobProgressStore` 10 项、快照读取 5 项、刷新可靠性 E2E 8 项、任务进度 E2E 2 项，以及任务时间线和断线重连浏览器检查均通过。浏览器测试复用仓库的启动和 TCP 故障夹具，使用动态回环端口，不依赖开发者的固定 CDP 端口。

剩余失败涉及 Windows 文件 URL/路径、Windows 不支持的文件名，以及测试清理时的文件占用；其中包含本次上游新增的 embedding cache 测试。完整失败用例清单保存在机器证据中，不能将这些失败计为通过，也不能仅凭错误类别断定每项都已排除产品缺陷。

## 远程检查与发布门槛

GitHub Actions CI run `52447078710` 对应自定义代码提交 `8037cde4`，完整 CI 通过：lint、类型检查、Linux 完整测试、构建，以及 amd64、arm64 的 Docker E2E、Helm 校验、kind 安装与运行检查均成功。Linux 测试为 2169 通过、0 失败、3 跳过、3 todo，共 208 个测试文件通过、1 个跳过，耗时 245.62 秒。详见 [CI 运行记录](https://github.com/DXShelley/docs-mcp-server/actions/runs/52447078710)。

合并前再次获取上游和 fork 远程，确认没有新增上游代码或并发集成提交，再按非快进合并将验证后的特性分支汇入 `dev_dxshelley`。本机从集成提交 `feecca60` 重新构建通过。后续仅补充本验收记录及 CONTRIBUTING 中的 CI 触发范围说明，未改变已通过 CI 的代码、依赖或 CI 配置；这些范围复用代码提交的验证结果，新推送触发的 CI 需按其独立 run 查询。

本次未修改包版本、创建发布标签或调用发布工作流。现有发布工作流仍面向原始 npm 包，自定义发布需要正确的 fork 发布目标及四段标签与 SemVer 字段映射。

生产性能、真实模型、来源和部署验证的边界继续以 [刷新可靠性验收](refresh-reliability-acceptance.md) 为准；代码推送和 CI 均不替代这些验收。
