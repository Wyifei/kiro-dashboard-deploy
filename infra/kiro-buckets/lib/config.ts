import { readFileSync } from 'node:fs';

export interface BucketConfig {
  /** Existing bucket name (the physical ID used for import). */
  name: string;
  /** Must match the live bucket so the import is drift-free. No effect on SSE-S3 objects. */
  bucketKeyEnabled: boolean;
  /** Must match the live bucket tags exactly, or the next deploy changes them. */
  tags: Record<string, string>;
}

export interface KiroBucketsConfig {
  account: string;
  region: string;
  kiroBucket: BucketConfig & {
    /** Prefix Kiro writes under; the Kiro console destination must be s3://<name>/<prefix>. */
    prefix: string;
    /** Region of the Kiro profile (used in the aws:SourceArn condition). */
    kiroProfileRegion: string;
  };
  templateBucket: BucketConfig;
  /**
   * Keep every flag off for the import itself (the import must not change anything),
   * then turn them on and deploy separately.
   */
  hardening: {
    /** Enable versioning on both buckets, with a lifecycle rule that expires old versions. */
    versioning: boolean;
    noncurrentVersionExpirationDays: number;
    /** Add a bucket policy that denies non-TLS requests to the template bucket. */
    templateBucketTlsOnlyPolicy: boolean;
  };
}

export function loadConfig(path: string): KiroBucketsConfig {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`Cannot read ${path}. Copy config.example.json to config.json and fill in your values.`);
  }
  const cfg = JSON.parse(raw) as KiroBucketsConfig;
  for (const key of ['account', 'region'] as const) {
    if (!cfg[key]) throw new Error(`${path}: "${key}" is required`);
  }
  if (!cfg.kiroBucket?.name || !cfg.templateBucket?.name) {
    throw new Error(`${path}: kiroBucket.name and templateBucket.name are required`);
  }
  if (!cfg.kiroBucket.prefix?.endsWith('/')) {
    throw new Error(`${path}: kiroBucket.prefix must end with "/" (for example "kiro/")`);
  }
  return cfg;
}
