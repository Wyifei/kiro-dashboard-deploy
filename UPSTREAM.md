# 代码来源

本仓库只包含部署 Kiro User Activity 看板（支持 Credit Pooling）所需的文件，来自两个上游仓库，各合并了一个尚未合入上游 main 的 PR。除合并 PR 外未做任何修改。

| 目录 | 上游仓库 | 基线 (main) | 合并的 PR | 合并后 commit |
|---|---|---|---|---|
| `data-collection/deploy/`、`data-collection/version.json` | [cloud-intelligence-dashboards-data-collection](https://github.com/aws-solutions-library-samples/cloud-intelligence-dashboards-data-collection) | `8e163af5ac721b4a6c00b57c9df08da136431cde` | [#495](https://github.com/aws-solutions-library-samples/cloud-intelligence-dashboards-data-collection/pull/495) Kiro user activity: collect the Usage_Limit column（head `63bfe870e6fe8c09f59dd1bbedcc0e8f347fa1e5`） | `faa97a0e67a6c987c227ae17633f8b3b9ef41d42`（本地） |
| `dashboard/kiro-user-activity/` | [cloud-intelligence-dashboards-framework](https://github.com/aws-solutions-library-samples/cloud-intelligence-dashboards-framework) | `fd5be8c1988c36abbf8b111ff0e3fbe54a7a33dd` | [#1612](https://github.com/aws-solutions-library-samples/cloud-intelligence-dashboards-framework/pull/1612) feat(kiro-user-activity): support Kiro credit pooling（head `f64f6fa5b66465ef7af4dd7f6445a7b8e57818cf`） | `cdba05dca084a724ade2a70d3ff1f548dedcd94d`（本地） |

文件映射：

- `dashboard/kiro-user-activity/kiro-user-activity.yaml` ← `dashboards/kiro-user-activity/kiro-user-activity.yaml`
- `dashboard/kiro-user-activity/kiro-user-activity-definition.yaml` ← `dashboards/kiro-user-activity/kiro-user-activity-definition.yaml`
- `dashboard/kiro-user-activity/CHANGELOG.md` ← `changes/CHANGELOG-kiro-user-activity.md`
- `data-collection/version.json` ← `data-collection/utils/version.json`
- `scripts/upload-templates.sh` 为本仓库新增，作用等同上游 `data-collection/utils/upload.sh`
- `infra/kiro-buckets/` 为本仓库新增：用 CDK 纳管 Kiro 报告桶和模板桶（见 README 附录），不来自上游

两个 PR 合入上游后，应改回使用官方发布版本（见 README 的“PR 合入上游之后”一节）。

## 许可证

- data-collection 部分：Apache License 2.0，见 `LICENSES/data-collection-LICENSE-Apache-2.0`
- framework（看板）部分：MIT No Attribution，见 `LICENSES/framework-LICENSE-MIT-0`
