# Skip-Ad-Data

[Skip-Ad](https://github.com/xiaobaiva999/Skip-Ad) 的反馈数据仓库（issue 结构化镜像 + 分析索引）。

## 架构（GitHub 即数据库，零外部服务）

| 数据库概念 | 本仓库对应物 |
| --- | --- |
| 表 | `data/issues/YYYY-MM.jsonl`（按 issue 创建月份归片，每行一条结构化记录） |
| 主键 | issue number（不可变、唯一） |
| 索引 | `data/dedup-index.json`（去重哈希 → 聚合计数） |
| 游标 | `data/state.json`（lastSeenUpdated 增量位点） |
| ETL | GitHub Actions 定时 pull（`scripts/etl.mjs`，每 10 分钟） |
| 视图 | `data/reports/YYYY-Www.md`（每周一自动周报） |
| 审计 | git history（每条记录何时入库、内容如何变化，永久可查） |

## 关键设计

- **PAT-free**：ETL 只读主仓库（公开 issue，GITHUB_TOKEN 认证 5000 req/h）、只写本仓库。**绝不写主仓库**——主仓库侧治理（归并/关闭/打标签）由主仓库 issue-gardener 负责，职责分离。
- **幂等自愈**：月度分片按 issue number 整行替换重写（非 append），解析逻辑升级后下次运行自动修正；历史月分片不受增量影响。
- **零噪声**：无变化不 commit（`git status --porcelain` 判定），仓库历史只含真实数据变化。
- **增量拉取**：`?since=游标` + `sort=updated&direction=desc` 翻页早停；首次运行自动全量回填（含 closed）。
- **PR 排除**：`/issues` 端点含 PR，ETL 一律跳过。

## 记录格式（SCHEMA 1）

见 `SCHEMA.json`。字段来源：

- **表单 issue**（主仓库 Issue Forms）：`fields` 提取自 `### 字段label` 锚点；
- **机器上报**（App「上传日志报告」，`[引擎日志]` 标题）：`machine` 提取自 `- 应用: …` / `- 上传设备号: …` 行；
- 去重哈希 = sha1(norm(title) + '|' + norm(目标应用))。

## 激活 ETL（二选一）

1. **网页端手动添加**（推荐，零令牌）：在本仓库新建 `.github/workflows/etl.yml`，粘贴 `docs/ci-workflows/etl.yml` 内容；
2. 令牌补 workflow scope 后：`git mv docs/ci-workflows/etl.yml .github/workflows/etl.yml` 推送。

激活后首次运行自动全量回填；手动触发可选 `backfill` 模式（清游标重拉）。

## 本地诊断

```bash
node scripts/etl.mjs            # 匿名读（60 req/h 限速）——诊断用，生产走 Actions
node scripts/etl.mjs --weekly   # 本地生成周报
```

## 与主仓库的红线关系

- 本仓库不进任何大文件（NDJSON 行上限截断 200 字符字段）；
- 主仓库 git pack 已贴近 jsDelivr 50MB 上限——**任何日志/数据只进本仓库**，永不进主仓库；
- 查询：`jq` / `grep` 直接查月度分片，例如 `jq -r '.fields["目标应用"]' data/issues/2026-12.jsonl | sort | uniq -c | sort -rn | head`。
