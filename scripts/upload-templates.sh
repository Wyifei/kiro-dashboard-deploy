#!/usr/bin/env bash
# 把 data-collection/deploy/ 下的 CloudFormation 模板上传到你自己的私有 S3 桶。
# 主模板 deploy-data-collection.yaml 里写死了子模板路径
#   https://<CFNSourceBucket>.s3.amazonaws.com/cfn/data-collection/v<版本>/<模块>.yaml
# 所以上传路径必须带同样的版本号，部署主 stack 时再把 CFNSourceBucket 指向这个桶。
#
# 用法: ./scripts/upload-templates.sh <模板桶名>
set -euo pipefail

BUCKET="${1:?用法: $0 <模板桶名>}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEPLOY_DIR="$ROOT/data-collection/deploy"
VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/data-collection/version.json")"
PREFIX="cfn/data-collection/v${VERSION}"

# 校验: 主模板引用的版本路径必须和 version.json 一致，否则子 stack 会找不到模板
if ! grep -q "${PREFIX}/module-kiro-user-activity.yaml" "$DEPLOY_DIR/deploy-data-collection.yaml"; then
  echo "错误: deploy-data-collection.yaml 中没有引用 ${PREFIX}/，版本号不一致" >&2
  exit 1
fi

# 校验: Kiro 模块必须是合并了 PR #495 的版本（包含 usage_limit 列）
if ! grep -q "'usage_limit'" "$DEPLOY_DIR/module-kiro-user-activity.yaml"; then
  echo "错误: module-kiro-user-activity.yaml 不包含 usage_limit，不是 PR #495 版本" >&2
  exit 1
fi

echo "上传 $DEPLOY_DIR/ -> s3://${BUCKET}/${PREFIX}/"
# 全量上传（与上游 data-collection/utils/upload.sh 一致）。只开 Kiro 模块时实际会读取的是
# deploy-data-collection.yaml、module-kiro-user-activity.yaml 和 source/step-functions/crawler-state-machine.json
aws s3 cp "$DEPLOY_DIR/" "s3://${BUCKET}/${PREFIX}/" --recursive

echo
echo "完成。部署主 stack 时使用:"
echo "  TemplateURL     = https://${BUCKET}.s3.amazonaws.com/${PREFIX}/deploy-data-collection.yaml"
echo "  CFNSourceBucket = ${BUCKET}"
