# Kiro 用户活动看板部署指南（单账户：Payer 账户即 Kiro 账户）

本仓库用于部署 AWS 官方 [Kiro User Activity Dashboard](https://docs.aws.amazon.com/guidance/latest/cloud-intelligence-dashboards/kiro-user-activity-dashboard.html)，并预先合并了两个尚未合入上游的 PR，使看板支持 **Kiro Credit Pooling（POOLING）** 模式：

| PR | 作用 |
|---|---|
| data-collection [#495](https://github.com/aws-solutions-library-samples/cloud-intelligence-dashboards-data-collection/pull/495) | 采集器保留报告中的 `Usage_Limit`（每个用户在池内的额度上限） |
| framework [#1612](https://github.com/aws-solutions-library-samples/cloud-intelligence-dashboards-framework/pull/1612) | 看板 v1.2.0：按 `usage_limit` 计算使用率，新增 Credit Pool 页，修复 CUR 中 Pool 计费的统计 |

两个 PR 必须一起使用：#1612 的 Athena view 直接读取 `usage_limit` 列，没有 #495 时创建 view 会失败。代码来源与 commit 见 [UPSTREAM.md](UPSTREAM.md)。

> 注意：这两个 PR 在上游尚未经过 review。建议先在测试环境验证，上线后用一个完整月份的数据与 Kiro 控制台、AWS 账单核对。

---

## 1. 适用场景与架构

**一个 AWS 账户（下称账户 A）同时是：**

- Payer 账户（Organizations 管理账户，或独立账户），出 CUR 账单；
- Kiro profile 所在账户，Kiro 用户活动报告写入该账户的 S3 桶。

本文档把所有组件都部署在账户 A，无需跨账户授权：

```
账户 A（Payer + Kiro）
┌────────────────────────────────────────────────────────────────────────┐
│ Kiro ──每天 02:00 UTC──> Kiro 报告桶 (kiro/AWSLogs/.../user_report/)      │
│                              │                                          │
│                  Lambda 每天 03:00 UTC 拉取 (第 3 步)                      │
│                              ▼                                          │
│ Data Exports ──> CUR 2.0   cid-data-<账户ID> ──> Glue/Athena              │
│   (第 2 步)   cid_data_export.cur2   optimization_data.kiro_user_activity │
│                              │                                          │
│                  Quick Suite SPICE 数据集 ──> Kiro 看板 ──> 分享给管理层   │
│                              (第 4~6 步)                                 │
└────────────────────────────────────────────────────────────────────────┘
```

> AWS 最佳实践建议使用独立的 Data Collection 账户，而不是 Payer 账户。若希望这样做，见文末[附录](#附录使用独立的-data-collection-账户aws-推荐)。

**部署完成后看板包含：** Executive Summary、Credit Tracking（每人用量与额度使用率）、Credit Pool（池总量、已用/未用、Seat 费用、Add-on 余额）、User Engagement、Model & Client Breakdown。

---

## 2. 部署前准备

### 2.1 权限与工具

- 在账户 A 中有部署权限：CloudFormation、IAM、S3、Lambda、Glue、Athena、EventBridge Scheduler、Quick Suite、Billing Data Exports（管理员权限最简单）。
- AWS CLI v2、git、**Python 3.11 及以上**（`cid-cmd` 要求）。
  - 也可以用 AWS CloudShell。请先执行 `python3 --version` 确认版本；如低于 3.11，需要先安装更新版本的 Python。

### 2.2 选择 Region

- 所有 stack、模板桶、Quick Suite 使用**同一个 Region**。
- **推荐 `us-east-1`**：Data Exports 在该 Region 可以直接用 CloudFormation 原生资源创建，模板桶的全局访问地址也最稳定。

### 2.3 设置变量（后续命令都会用到）

```bash
export AWS_REGION=us-east-1
export ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export KIRO_BUCKET=<Kiro 用户活动报告所在的 S3 桶名>
export TEMPLATE_BUCKET=cid-kiro-templates-${ACCOUNT_ID}   # 用于存放本仓库模板的新私有桶
echo "账户: $ACCOUNT_ID  Region: $AWS_REGION  Kiro 桶: $KIRO_BUCKET"
```

### 2.4 检查 Kiro 报告

Kiro 用户活动报告需要已在 Kiro 控制台中开启并写入 `KIRO_BUCKET`。采集器**只读取 `kiro/` 前缀**下的这个路径：

```
kiro/AWSLogs/<账户ID>/KiroLogs/user_report/<region>/<yyyy>/<mm>/<dd>/...csv
```

**Kiro 控制台中的 S3 位置必须写到 `kiro/` 前缀**，即 `s3://<KIRO_BUCKET>/kiro/`，不能只写桶名 `s3://<KIRO_BUCKET>/`：

- Kiro 会在你填写的位置下自动生成 `AWSLogs/...`。填桶根目录时，报告会写到 `AWSLogs/...`，采集器读不到；
- 如果桶策略只允许 `q.amazonaws.com` 写 `kiro/*`（推荐写法，也是本仓库 CDK 桶策略的写法），写根目录会被拒绝，桶会**一直为空**，而 Lambda 仍然返回 `total_files_copied: 0`、`errors` 为空，看起来一切正常。

开启或修改后需要注意：

- 报告每天 02:00 UTC 生成，内容是前一天的使用数据，**开启之前的日期不会补发**。所以开启后第二天才会看到第一个文件。
- 新版 Kiro 控制台保存设置时，CloudTrail 中记录的是 `q.amazonaws.com` 的 `PutEnterpriseManagementResourceFiles` 和 `PublishEnterpriseManagementResource`，而不是 `UpdateProfile`。可以用下面的命令确认当前生效的目标路径：

```bash
aws cloudtrail lookup-events --region "$AWS_REGION" \
  --lookup-attributes AttributeKey=EventName,AttributeValue=PutEnterpriseManagementResourceFiles \
  --max-results 1 --query 'Events[0].CloudTrailEvent' --output text \
  | python3 -c 'import json,sys; e=json.load(sys.stdin); print(e["eventTime"]); [print(l) for f in e["requestParameters"]["files"] for l in f["content"].splitlines() if "destination" in l]'
```

应能看到 `user_activity_report.csv_destination: "s3://<KIRO_BUCKET>/kiro/"`。CloudTrail 事件可能有 5~15 分钟的延迟。如果同时开启了 Prompt logging，它的目标路径同样要和桶策略允许的前缀一致。

```bash
# 1) 确认有报告文件（应能看到 KIRO_IDE / KIRO_CLI / KIRO_CREW 等 CSV）
aws s3 ls "s3://${KIRO_BUCKET}/kiro/AWSLogs/${ACCOUNT_ID}/KiroLogs/user_report/" --recursive | tail -5

# 2) 查看桶的加密方式
aws s3api get-bucket-encryption --bucket "$KIRO_BUCKET"
```

- 第 1 条命令没有输出：说明报告不在 `kiro/` 前缀下，见[常见问题](#8-常见问题)。
- 第 2 条命令显示 `aws:kms`，并且 `KMSMasterKeyID` 是客户管理的 KMS key：记下这个 key 的 ARN，第 3 步要用。显示 `AES256` 则无需处理。

---

## 3. 第 1 步：CUR 2.0（Data Exports）

看板中的成本、Seat、Credit Pool 页依赖 CUR 2.0。

**先检查是否已有：**

```bash
aws glue get-table --region "$AWS_REGION" --database-name cid_data_export --name cur2 --query 'Table.Name' --output text
```

能返回 `cur2`，说明账户已部署过 CID 的 Data Exports，**跳过本步**。否则执行：

```bash
aws cloudformation create-stack --region "$AWS_REGION" \
  --stack-name CID-DataExports-Destination \
  --template-url https://aws-managed-cost-intelligence-dashboards.s3.amazonaws.com/cfn/data-exports-aggregation.yaml \
  --capabilities CAPABILITY_IAM CAPABILITY_NAMED_IAM \
  --parameters \
    ParameterKey=DestinationAccountId,ParameterValue=${ACCOUNT_ID} \
    ParameterKey=SourceAccountIds,ParameterValue=${ACCOUNT_ID} \
    ParameterKey=ManageCUR2,ParameterValue=yes \
    ParameterKey=LegacyLocalBucket,ParameterValue=no

aws cloudformation wait stack-create-complete --region "$AWS_REGION" --stack-name CID-DataExports-Destination
```

说明：

- 单账户场景下，目标账户和源账户都是账户 A，而且 `SourceAccountIds` 的**第一个**必须是账户 A 自己。这样一个 stack 就同时完成了 CUR 2.0 的创建和接收，**不需要再部署 Source stack**。
- 第一次投递通常需要 24 小时，最长 72 小时。在此期间可以继续后面的步骤，Credit Pool 等成本页会暂时为空。
- 需要历史数据时，在账户 A 开支持工单（Billing 类别），申请对 Data Export `cid-cur2` 回填最多 14 个月的数据。

---

## 4. 第 2 步：Data Collection（Kiro 模块，含 PR #495）

官方模板发布在 AWS 的公共桶里，但那里的版本还不包含 #495。所以需要把本仓库的模板上传到你自己的私有桶，再从这个桶部署。

### 4.1 创建私有模板桶并上传

```bash
git clone https://github.com/Wyifei/kiro-dashboard-deploy.git && cd kiro-dashboard-deploy

# us-east-1 创建桶时不能带 LocationConstraint；其他 Region 需要加上
if [ "$AWS_REGION" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "$TEMPLATE_BUCKET" --region us-east-1
else
  aws s3api create-bucket --bucket "$TEMPLATE_BUCKET" --region "$AWS_REGION" \
    --create-bucket-configuration LocationConstraint="$AWS_REGION"
fi
aws s3api put-public-access-block --bucket "$TEMPLATE_BUCKET" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true

./scripts/upload-templates.sh "$TEMPLATE_BUCKET"
```

模板桶保持私有即可：CloudFormation 会用部署者自己的凭证读取模板。

模板桶的作用：它是 Data Collection stack 的 `CFNSourceBucket`。CloudFormation 从这里加载子 stack 模板（如 `module-kiro-user-activity.yaml`）和 Step Functions 定义（`source/step-functions/crawler-state-machine.json`）。采集 Lambda 日常运行不读取它，但**以后每次 update `CidDataCollectionStack` 都需要它**，所以在切回官方模板（见第 9 节）之前不要删除。

> 这一步和 2.4 中的 Kiro 报告桶都是用 CLI 创建的。如果希望这两个桶也用 IaC 管理，部署完成后可以按[附录：用 CDK 纳管 Kiro 报告桶和模板桶](#附录用-cdk-纳管-kiro-报告桶和模板桶)把它们导入 CDK stack。

### 4.2 部署 Data Collection stack

> 本节假设账户 A 中**还没有** Data Collection stack。如果已有（例如已经在用 CID 的其他采集模块），不要另建新 stack，见[常见问题](#8-常见问题)。

```bash
aws cloudformation create-stack --region "$AWS_REGION" \
  --stack-name CidDataCollectionStack \
  --template-url "https://${TEMPLATE_BUCKET}.s3.amazonaws.com/cfn/data-collection/v3.14.12/deploy-data-collection.yaml" \
  --capabilities CAPABILITY_IAM CAPABILITY_NAMED_IAM CAPABILITY_AUTO_EXPAND \
  --parameters \
    ParameterKey=ManagementAccountID,ParameterValue=${ACCOUNT_ID} \
    ParameterKey=CFNSourceBucket,ParameterValue=${TEMPLATE_BUCKET} \
    ParameterKey=IncludeKiroUserActivityModule,ParameterValue=yes \
    ParameterKey=KiroSourceBuckets,ParameterValue=${KIRO_BUCKET}
    # Kiro 桶如果使用客户管理的 KMS key，在上一行末尾加 " \"，再加上这一行：
    # ParameterKey=KiroSourceBucketsKmsKeyArns,ParameterValue=<KMS key ARN>

aws cloudformation wait stack-create-complete --region "$AWS_REGION" --stack-name CidDataCollectionStack
```

参数说明：

- `ManagementAccountID`：必填参数，这里填账户 A 自己。只开 Kiro 模块时，**不需要**部署官方文档中的 Read Permissions stack 或 StackSet。
- 其他模块全部保持默认值 `no`。
- 会创建的资源：采集 Lambda `CID-DC-kiro-user-activity-Lambda`（每天 03:00 UTC 运行）、数据桶 `cid-data-<账户ID>`、Glue 表 `optimization_data.kiro_user_activity`。

### 4.3 Kiro 报告桶的访问权限

Lambda 和 Kiro 报告桶在**同一个账户**里。stack 已经给 Lambda 角色加了读取 `kiro/*` 的 IAM 权限，所以**一般不需要修改 bucket policy**。需要确认两点：

1. 桶策略中没有会拦截该角色的显式 `Deny`（例如限定 VPC endpoint 或特定角色的条件）。
2. 如果是 SSE-KMS 加密：除了 4.2 中的 `KiroSourceBucketsKmsKeyArns` 参数外，KMS key 的 key policy 还需要允许账户内的 IAM 授权。也就是包含默认的 `Enable IAM User Permissions`（`arn:aws:iam::<账户ID>:root`）语句。如果没有，就把 Kiro 子 stack 输出 `KmsKeyPolicyExample` 中的第一条（Decrypt）语句加到 key policy 里。

（如果希望和官方文档保持一致，也可以把 Kiro 子 stack 输出 `BucketPolicyExample` 中的两条 `AllowCIDKiroDataCollection*` 语句加到桶策略里，不会有副作用。）

### 4.4 验证采集

```bash
aws lambda invoke --region "$AWS_REGION" --function-name CID-DC-kiro-user-activity-Lambda kiro-output.json && cat kiro-output.json
```

- 预期结果是 `"statusCode": 200`，并且 `total_files_copied` 大于 0（第一次运行会回填所有历史报告）。
- `errors` 不为空时，见[常见问题](#8-常见问题)。

然后在 Athena 控制台中执行下面的查询，确认 `usage_limit` 有值（Pool 用户一般是管理员设置的上限，`999999` 表示没有设置个人上限）：

```sql
SELECT date, user_email, client_type, subscription_tier, usage_limit, credits_used
FROM optimization_data.kiro_user_activity
ORDER BY date DESC
LIMIT 20;
```

---

## 5. 第 3 步：开通 Amazon Quick Suite

账户 A 中如果还没有 Quick Suite（原 QuickSight）：

1. 在控制台搜索 **Quick**，注册 **Enterprise** 版本，Region 选第 2.2 节确定的 Region。
2. **认证方式**：如果要通过公司身份源（Azure AD、Okta 等）把看板分享给管理层，选 **IAM Identity Center**。注意：**认证方式开通后不能再修改**。
3. 确认部署者自己是 Quick Suite 的 Admin/Author 用户。

---

## 6. 第 4 步：部署看板（含 PR #1612）

在本仓库根目录执行：

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install --upgrade "cid-cmd>=4.4.21"

cid-cmd deploy \
  --resources ./dashboard/kiro-user-activity/kiro-user-activity.yaml \
  --dashboard-id kiro-user-activity \
  --athena-workgroup CID \
  --athena-database cid_data_export \
  --cur-database cid_data_export \
  --cur-table-name cur2 \
  --data-collection-database-name optimization_data
```

- `--resources` 指向本仓库里合并了 #1612 的看板定义，会覆盖官方目录中的旧版本。
- `cid-cmd` 是交互式的，请在真正的终端里运行（不要放到脚本或 CI 中）。遇到提示时按需选择：
  - DataSource：选 `CID-CMD-Athena <CREATE NEW DATASOURCE>`；
  - QuickSight role：选 `CidCmdQuickSightDataSourceRole <ADD NEW ROLE>`（会创建该角色和一个名为 `AthenaAccess` 的客户托管策略）；
  - timezone：选 `Asia/Shanghai`（SPICE 定时刷新使用的时区）；
  - Quick Suite 用户：选部署者自己。
- 部署完成后会输出看板的 URL。
- 如果命令在打印 `Region: ...` 后**没有任何提示就结束**，这是 cid-cmd 4.4.21 的一个偶发问题（首次查询 `cid_parameters` 表时的竞态），直接重新执行同一条命令即可。
- 不能交互时，可以追加参数 `--quicksight-user <用户名> --quicksight-datasource-id CID-CMD-Athena --quicksight-datasource-role CidCmdQuickSightDataSourceRole --timezone Asia/Shanghai -y`。注意：这种方式要求角色 `CidCmdQuickSightDataSourceRole` **已经存在**（cid-cmd 不会用这个参数新建角色），所以第一次部署建议用交互方式。

**调整 SPICE 刷新时间。** cid-cmd 创建的每日刷新时间不一定在采集 Lambda（03:00 UTC）之后。建议把两个数据集都改为北京时间 12:00（04:00 UTC），保证当天导入的数据当天可见：

```bash
for DS in $(aws quicksight list-data-sets --region "$AWS_REGION" --aws-account-id "$ACCOUNT_ID" \
    --query "DataSetSummaries[?Name=='kiro_user_activity' || Name=='kiro_cur_view'].DataSetId" --output text); do
  aws quicksight update-refresh-schedule --region "$AWS_REGION" --aws-account-id "$ACCOUNT_ID" --data-set-id "$DS" \
    --schedule '{"ScheduleId":"cid","RefreshType":"FULL_REFRESH","ScheduleFrequency":{"Interval":"DAILY","Timezone":"Asia/Shanghai","TimeOfTheDay":"12:00"}}'
done
```

如果某个数据集提示 schedule 不存在，把 `update-refresh-schedule` 换成 `create-refresh-schedule` 再执行一次。

首次加载数据并检查看板：

```bash
cid-cmd refresh --dashboard-id kiro-user-activity

# 应返回 null；返回错误列表说明看板定义有问题（cid-cmd 运行成功不代表看板没有错误）
aws quicksight describe-dashboard-definition --region "$AWS_REGION" \
  --aws-account-id "$ACCOUNT_ID" --dashboard-id kiro-user-activity --query 'Errors'
```

> 如果账户中**以前装过旧版 Kiro 看板**：`cid-cmd` 不会替换已经存在的 Athena view。需要先在 Athena 中执行 `dashboard/kiro-user-activity/kiro-user-activity.yaml` 里两个 view 的 `CREATE OR REPLACE VIEW` 语句，再执行 `cid-cmd update --recursive --dashboard-id kiro-user-activity --resources ./dashboard/kiro-user-activity/kiro-user-activity.yaml`（`--recursive` 必须写在其他选项前面），然后刷新两个 SPICE 数据集。详见 `dashboard/kiro-user-activity/CHANGELOG.md` 中的 Upgrading 一节。

---

## 7. 第 5 步：分享给管理层

1. 在 Quick Suite 的“管理用户”页面，把管理层添加为 **Reader**（或者通过 IAM Identity Center 的用户组添加）。
2. 打开看板，点击右上角 **Share**，添加这些用户或用户组。也可以用命令行：`cid-cmd share --dashboard-id kiro-user-activity`。
3. 看板顶部的 **Billing period** 请选择一个**完整的自然月**（默认是上个月）。Kiro 的额度按自然月重置，只选半个月会低估使用率。

**日常运行：** Kiro 每天 02:00 UTC 生成报告，采集 Lambda 03:00 UTC 拉取，SPICE 数据集按 `cid-cmd` 创建的计划每天刷新。正常情况下不需要人工操作。

---

## 8. 常见问题

| 现象 | 原因与处理 |
|---|---|
| Lambda 返回 `total_files_copied: 0`，`errors` 为空 | 所有报告都已导入，这是正常的。如果是第一次运行，检查 2.4 中的路径，以及 `KiroSourceBuckets` 参数是否写对 |
| Kiro 报告桶一直是空的（`aws s3 ls s3://<KIRO_BUCKET>/ --recursive` 没有任何对象） | 最常见的原因是 Kiro 控制台中的 S3 位置写成了桶根目录 `s3://<KIRO_BUCKET>/`，而桶策略只允许写 `kiro/*`。改成 `s3://<KIRO_BUCKET>/kiro/`，然后等下一个 02:00 UTC（见 2.4）。另外确认该 Kiro profile 下当天确实有用户使用过 Kiro |
| `errors` 中有 `AccessDenied` | 检查桶策略中的显式 `Deny`，以及 KMS 的配置（见 4.3） |
| 报告不在 `kiro/` 前缀下 | 主 stack 没有暴露前缀参数，Kiro 模块默认只读 `kiro/`。编辑 `data-collection/deploy/deploy-data-collection.yaml`，给 `KiroUserActivityModule` 的 `Parameters` 加上 `KiroActivityPrefix: "<你的前缀>/"`，然后重新上传模板并更新 stack |
| 创建 view 时报 `usage_limit` 列不存在 | Data Collection 不是 #495 版本。确认 4.2 使用的是你自己的模板桶，并且 `CFNSourceBucket` 也指向这个桶 |
| `usage_limit` 为空 | 这部分数据是在 #495 部署之前导入的（采集器不会重新导入已经处理过的文件），或者原始报告本身没有这一列。可以删除 `s3://cid-data-<账户ID>/kiro-user-activity/` 下对应的文件，再手动运行 Lambda 重新导入（这是删除操作，请先确认） |
| Recommendation 列显示 “Pooled - Set Limit”，Allowance 为空 | 这些用户的 `usage_limit` 是 `999999`，即在池内没有设置个人上限，看板无法计算使用率。属于正常的提示，建议在 Kiro 控制台为其设置上限 |
| Credit Pool / 成本页为空 | CUR 2.0 还没有完成首次投递（24~72 小时），或者还没有申请回填。数据到达后执行 `cid-cmd refresh --dashboard-id kiro-user-activity` |
| `pip install` 装出来的版本低于 4.4.21 | Python 版本低于 3.11，pip 会退回安装旧版本。请升级 Python |
| 账户里已经有 Data Collection stack | 不要再新建一个 stack。如果已有的 stack 是官方版本，修改 `CFNSourceBucket` 会让**所有**已启用的模块都改用你桶里的模板。建议等 #495 合入上游后，直接用官方模板更新 stack 并打开 Kiro 模块；或者先评估已启用的模块，再对已有 stack 执行 update-stack（使用本仓库模板，保留原有参数，只修改 `CFNSourceBucket`、`IncludeKiroUserActivityModule` 和 `KiroSourceBuckets`） |

---

## 9. PR 合入上游之后

两个 PR 都在官方发布版本中可用后，切回官方版本：

1. **Data Collection**：用官方模板 `https://aws-managed-cost-intelligence-dashboards-us-east-1.s3.amazonaws.com/cfn/data-collection/deploy-data-collection.yaml` 更新 `CidDataCollectionStack`，并把 `CFNSourceBucket` 改回 `aws-managed-cost-intelligence-dashboards`。表结构相同，不需要重新导入数据。之后可以删除模板桶 `TEMPLATE_BUCKET`（如果已经用附录中的 CDK stack 纳管，见附录中的“删除”说明）。
2. **看板**：执行 `cid-cmd update --recursive --dashboard-id kiro-user-activity`（不带 `--resources`，使用官方目录中的版本）。

---

## 10. 卸载

```bash
cid-cmd delete --dashboard-id kiro-user-activity
aws cloudformation delete-stack --region "$AWS_REGION" --stack-name CidDataCollectionStack
aws cloudformation delete-stack --region "$AWS_REGION" --stack-name CID-DataExports-Destination   # 如果是第 1 步新建的
```

数据桶 `cid-data-<账户ID>` 和模板桶需要另外确认后手动清空、删除。Kiro 报告桶不受影响。

如果用附录中的 CDK stack `CID-Kiro-Buckets` 纳管了两个桶：这个 stack 开启了终止保护，所有资源都是 `Retain`，删除 stack 只会解除纳管，**不会删除桶**。见附录中的“删除”说明。

---

## 附录：使用独立的 Data Collection 账户（AWS 推荐）

如果把 Data Collection 和看板部署在一个独立账户 B，与上面的单账户流程相比有这些区别：

| 项目 | 单账户（本文） | 独立账户 B |
|---|---|---|
| CUR 2.0 | 在 A 部署一个 stack，`SourceAccountIds` 填 A | 在 B 部署 Destination stack（`DestinationAccountId`=B，`SourceAccountIds`=A）；在 A 部署 Source stack（`DestinationAccountId`=B） |
| Data Collection、Quick Suite、看板 | 部署在 A | 部署在 B（第 2、4~6 步中的账户都换成 B） |
| `ManagementAccountID` | A | A |
| Kiro 报告桶策略 | 一般不需要修改 | **必须**在 A 的 Kiro 桶上添加 `BucketPolicyExample` 中的读取语句（输出在 B 的 Kiro 子 stack 中） |
| SSE-KMS | 同账户，IAM 授权即可 | A 的 key policy 必须添加 `KmsKeyPolicyExample` 中的语句 |

---

## 附录：用 CDK 纳管 Kiro 报告桶和模板桶

2.4 中的 Kiro 报告桶和 4.1 中的模板桶都是用 CLI 创建的，不属于任何 stack。`infra/kiro-buckets/` 是一个 CDK（TypeScript）应用，用 `cdk import` 把这两个已有的桶，以及 Kiro 报告桶的桶策略，**原样**纳入 stack `CID-Kiro-Buckets`。导入本身不会修改桶，之后再通过单独的一次部署做加固。

| 资源（logical ID） | 对应的桶 | 说明 |
|---|---|---|
| `KiroReportBucket` + `KiroReportBucketPolicy` | `KIRO_BUCKET` | 桶策略包含两条语句：`KiroLogsWrite`（只允许 `q.amazonaws.com` 写 `kiro/*`）和 `DenyInsecureTransport` |
| `CidTemplateBucket` | `TEMPLATE_BUCKET` | 加固后新建 `CidTemplateBucketPolicy`（`DenyInsecureTransport`） |

- 所有资源都是 `DeletionPolicy: Retain` 和 `UpdateReplacePolicy: Retain`，stack 开启了终止保护。
- 使用 L1（`Cfn*`）构造，并用 `overrideLogicalId` 固定 logical ID。导入后**不要修改 logical ID**，否则 CloudFormation 会替换（新建）桶。
- 只适用于本文的单账户场景（Kiro 报告桶、Kiro profile 和这个 stack 在同一个账户）。
- 前提：账户已执行过 `cdk bootstrap`，本机有 Node.js 20 及以上版本。

### A.1 准备配置

账户相关的值放在 `config.json` 中，这个文件已经加入 `.gitignore`，不会提交到仓库：

```bash
cd infra/kiro-buckets
npm ci
cp config.example.json config.json
```

先读取两个桶的现有配置，然后按实际值编辑 `config.json`：

```bash
for B in "$KIRO_BUCKET" "$TEMPLATE_BUCKET"; do
  echo "== $B"
  aws s3api get-bucket-encryption --bucket "$B" --query 'ServerSideEncryptionConfiguration.Rules[0]'
  aws s3api get-bucket-tagging    --bucket "$B" --query TagSet 2>/dev/null || echo "no tags"
  aws s3api get-bucket-versioning --bucket "$B"
  aws s3api get-bucket-policy     --bucket "$B" --query Policy --output text 2>/dev/null || echo "no policy"
done
```

| 字段 | 填写 |
|---|---|
| `account` / `region` | 账户 A 和第 2.2 节的 Region |
| `kiroBucket.name` / `templateBucket.name` | `KIRO_BUCKET` / `TEMPLATE_BUCKET` |
| `kiroBucket.prefix` | `kiro/`，和 Kiro 控制台中的 S3 位置一致 |
| `kiroBucket.kiroProfileRegion` | Kiro profile 所在的 Region（用于桶策略中的 `aws:SourceArn` 条件） |
| `*.bucketKeyEnabled` / `*.tags` | 和上面命令的输出**完全一致** |
| `hardening.*` | 导入前全部保持 `false` |

本 stack 描述的是 SSE-S3（`AES256`）加密、阻止公共访问、`BucketOwnerEnforced` 的桶。如果你的桶使用 SSE-KMS、已经开启版本控制，或者桶策略中还有其他语句，需要先修改 `lib/kiro-buckets-stack.ts`，让它和现网一致，再执行导入。否则下一次部署会把这些配置改掉。

### A.2 导入

```bash
npx cdk synth --strict
npm run import      # 根据 config.json 生成 resource-mapping.json，然后执行 cdk import
npm run drift       # 应显示 No drift detected
```

`cdk drift` 不检查桶策略（会显示为 unchecked），需要手工比对 `aws s3api get-bucket-policy` 的输出和 `cdk.out/CidKiroBuckets.template.json` 中的 `KiroReportBucketPolicy`。

导入时不能同时添加 Output，所以导入后 `cdk diff` 会显示两个新增的 Output。再执行一次 `npx cdk deploy CidKiroBuckets` 即可，这一步不改动任何资源。

### A.3 加固（单独部署）

在 `config.json` 中把 `hardening.versioning` 和 `hardening.templateBucketTlsOnlyPolicy` 改为 `true`，然后：

```bash
npx cdk diff CidKiroBuckets      # 只能看到 [~] 修改和 [+] CidTemplateBucketPolicy，不能出现替换
npx cdk deploy CidKiroBuckets
```

部署后会有这些变化：

- 两个桶开启版本控制，并添加生命周期规则：非当前版本在 `noncurrentVersionExpirationDays`（默认 30）天后删除，未完成的分段上传 7 天后清理，清除过期的删除标记。注意：版本控制开启后**只能暂停，不能关闭**；
- 模板桶新增只允许 HTTPS 访问的桶策略。CloudFormation 通过 HTTPS 读取模板，所以不影响 `CidDataCollectionStack` 的更新。可以用 `aws cloudformation validate-template --template-url https://${TEMPLATE_BUCKET}.s3.amazonaws.com/cfn/data-collection/v3.14.12/module-kiro-user-activity.yaml` 验证。

### A.4 日常维护

- 修改 Kiro 报告桶的前缀或桶策略时，改 `config.json` 或 `lib/kiro-buckets-stack.ts`，然后执行 `cdk diff` 和 `cdk deploy`，**不要再用 CLI 直接修改**，否则会产生漂移。
- 如果换了 Kiro 报告桶，还要同步更新 `CidDataCollectionStack` 的参数 `KiroSourceBuckets`。

### A.5 删除

删除 stack 只会解除纳管，桶和其中的数据都会保留：

```bash
aws cloudformation update-termination-protection --region "$AWS_REGION" --stack-name CID-Kiro-Buckets --no-enable-termination-protection
aws cloudformation delete-stack --region "$AWS_REGION" --stack-name CID-Kiro-Buckets
```

如果确实要删除桶，需要另外确认后手动清空，再删除桶。开启了版本控制的桶需要同时删除所有对象版本和删除标记。模板桶在切回官方模板（第 9 节）之前不能删除。
