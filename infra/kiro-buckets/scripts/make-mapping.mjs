// Writes resource-mapping.json (logical ID -> existing bucket) from config.json for `cdk import`.
// Usage: node scripts/make-mapping.mjs [config.json]
import { readFileSync, writeFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(process.argv[2] ?? 'config.json', 'utf8'));
const mapping = {
  KiroReportBucket: { BucketName: cfg.kiroBucket.name },
  KiroReportBucketPolicy: { Bucket: cfg.kiroBucket.name },
  CidTemplateBucket: { BucketName: cfg.templateBucket.name },
};
writeFileSync('resource-mapping.json', JSON.stringify(mapping, null, 2) + '\n');
console.log('wrote resource-mapping.json:', JSON.stringify(mapping));
