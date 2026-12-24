# Spec Delta

## MODIFIED Requirements

### Requirement: Interrupted Job Handling When Recovery Disabled

When the PipelineManager starts set to mark interrupted jobs failed, it SHALL mark every interrupted version without a recoverable remote collection or pending import (a RUNNING or QUEUED version no process has shown alive for four heartbeat intervals) as FAILED with the error message "Job interrupted".

This ensures users can see the job failed and manually restart it via the Refresh button. Server commands started without job recovery use this setting.

#### Scenario: Stuck RUNNING job marked as FAILED on startup
- **GIVEN** a version without a recoverable remote collection or pending import exists in the database with status RUNNING from a previous interrupted session, and no process has shown it alive for four intervals
- **WHEN** PipelineManager starts set to mark interrupted jobs failed
- **THEN** the version status SHALL be updated to FAILED
- **AND** the error message SHALL be "Job interrupted"
- **AND** the job SHALL NOT be added to the in-memory queue

#### Scenario: Stuck QUEUED job marked as FAILED on startup
- **GIVEN** a version without a recoverable remote collection or pending import exists in the database with status QUEUED from a previous interrupted session, and no process has shown it alive for four intervals
- **WHEN** PipelineManager starts set to mark interrupted jobs failed
- **THEN** the version status SHALL be updated to FAILED
- **AND** the error message SHALL be "Job interrupted"

#### Scenario: Multiple interrupted jobs all marked as FAILED
- **GIVEN** multiple interrupted versions without recoverable remote collection or pending import records exist with RUNNING or QUEUED status
- **WHEN** PipelineManager starts set to mark interrupted jobs failed
- **THEN** all those interrupted versions SHALL be marked as FAILED

### Requirement: Job Recovery Using Refresh Mechanism

When the PipelineManager starts set to recover interrupted jobs, it SHALL recover every interrupted version without a recoverable remote collection or pending import using the `enqueueRefreshJob()` mechanism to continue where it left off.

#### Scenario: Recover interrupted RUNNING job via refresh
- **GIVEN** an interrupted version without a recoverable remote collection or pending import exists with status RUNNING and has stored scraper options
- **WHEN** PipelineManager starts set to recover interrupted jobs
- **THEN** the system SHALL call `enqueueRefreshJob()` for that version
- **AND** the job SHALL be added to the in-memory queue

#### Scenario: Recover interrupted QUEUED job via refresh
- **GIVEN** an interrupted version without a recoverable remote collection or pending import exists with status QUEUED and has stored scraper options
- **WHEN** PipelineManager starts set to recover interrupted jobs
- **THEN** the system SHALL call `enqueueRefreshJob()` for that version

#### Scenario: Recovery failure marks job as FAILED
- **GIVEN** an interrupted version without a recoverable remote collection or pending import exists with status RUNNING but has no stored scraper options
- **WHEN** PipelineManager starts set to recover interrupted jobs
- **AND** `enqueueRefreshJob()` fails with an error
- **THEN** the version status SHALL be updated to FAILED
- **AND** the error message SHALL contain the failure reason

### Requirement: One-Shot Commands Leave Interrupted Jobs Alone

A local one-shot command that runs a job (`scrape`, `refresh`), and a server started read-only, SHALL start its pipeline set to leave interrupted jobs alone: it SHALL NOT change the status of any version other than one its own job works on, and SHALL NOT recover other versions. The process that runs jobs on the store handles interrupted ones.

#### Scenario: CLI scrape while a server runs a job on the same store
- **GIVEN** a version has status RUNNING because another process is scraping it
- **WHEN** a local `scrape` of a different library starts and finishes on the same store
- **THEN** the other version's status SHALL still be RUNNING

#### Scenario: CLI refresh leaves an interrupted job for the server
- **GIVEN** a version has status QUEUED from an interrupted session
- **WHEN** a local `refresh` of a different version runs on the same store
- **THEN** the interrupted version's status SHALL still be QUEUED
- **AND** the version SHALL NOT be recovered by the command

#### Scenario: Read-only server beside a worker
- **GIVEN** a version has status RUNNING because a worker on the same store is scraping it
- **WHEN** `mcp` or the default command starts read-only on that store
- **THEN** the version's status SHALL still be RUNNING

#### Scenario: Server commands still handle interrupted jobs
- **GIVEN** a version without a recoverable remote collection or pending import has status RUNNING from an interrupted session
- **WHEN** a server command (`worker`, `web`, `mcp`, or the default command) starts on the store, not read-only
- **THEN** it SHALL recover the version when started with `--resume` (`worker` and the default command offer it), and otherwise mark it FAILED with "Job interrupted"

## ADDED Requirements

### Requirement: Durable remote collection resumes its original execution and import

具备任务处理能力的服务启动或与 GitHub 的连接恢复后，系统 SHALL 自动恢复未取消的远程采集及待导入任务，不受普通本机任务是否启用自动刷新恢复的设置影响。恢复 SHALL 继续跟踪原远程运行并接续下载或导入，不因重启重新提交采集，也不重复创建文档。一次性命令和只读进程 SHALL 不接管这些任务。

#### Scenario: Service restarts while GitHub is running
- **WHEN** GitHub 仍在运行，部署机器服务重启且普通任务恢复未启用
- **THEN** 系统按原任务标识继续跟踪同一次运行，不创建新采集

#### Scenario: The connection returns after collection completes
- **WHEN** GitHub 已采集成功，部署机器与 GitHub 的网络连接恢复
- **THEN** 系统获取该成功结果并继续原导入任务，不将连接中断报告为采集完成

#### Scenario: Indexing is interrupted
- **WHEN** 完整产物已取得，但部署机器在索引或发布前重启
- **THEN** 系统复用有效结果恢复导入，原版本继续可检索

### Requirement: Explicit cancellation survives recovery

用户主动取消远程采集或导入后，系统 SHALL 持久保留取消决定，恢复时 SHALL 不重新调度该任务，迟到的远程结果 SHALL 不导入。服务正常停机或崩溃 SHALL 不等同于用户主动取消。

#### Scenario: A cancelled run completes while the service is offline
- **WHEN** 用户取消后服务退出，GitHub 运行随后完成
- **THEN** 服务恢复后任务仍为取消，结果不发布

#### Scenario: Service shuts down without a user cancellation
- **WHEN** 服务停止时远程任务尚未结束，且用户未取消
- **THEN** 任务保持可恢复，不被标为用户取消
