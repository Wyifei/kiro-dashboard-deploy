import { CfnOutput, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import type { BucketConfig, KiroBucketsConfig } from './config.ts';

export interface KiroBucketsStackProps extends StackProps {
  config: KiroBucketsConfig;
}

/**
 * Adopts two buckets that were created with the AWS CLI before this stack existed:
 *
 *  - Kiro report bucket: Kiro writes the daily user activity CSV under `<prefix>`,
 *    and the CID collector Lambda reads it from there (stack parameter KiroSourceBuckets).
 *  - CID template bucket: holds the data-collection CloudFormation templates and the
 *    Step Functions definition that CidDataCollectionStack references (parameter CFNSourceBucket).
 *
 * With every `hardening` flag off, the template mirrors the live buckets so the import
 * changes nothing. Turn the flags on afterwards and deploy separately (`cdk diff` first).
 *
 * L1 (Cfn*) constructs are used on purpose: L2 Bucket adds defaults and helper resources
 * that would not match the existing buckets. Logical IDs are pinned with overrideLogicalId,
 * because renaming one after import would make CloudFormation replace the bucket.
 */
export class KiroBucketsStack extends Stack {
  constructor(scope: Construct, id: string, props: KiroBucketsStackProps) {
    super(scope, id, props);
    const { kiroBucket: kiro, templateBucket: tpl, hardening } = props.config;

    // ---------- Kiro user activity report bucket ----------
    const kiroBucket = new s3.CfnBucket(this, 'KiroReportBucket', bucketProps(kiro, hardening));
    blockSseC(kiroBucket);
    retain(kiroBucket, 'KiroReportBucket');

    const kiroArn = `arn:${this.partition}:s3:::${kiro.name}`;
    const kiroPolicy = new s3.CfnBucketPolicy(this, 'KiroReportBucketPolicy', {
      bucket: kiro.name,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            // Kiro (service principal q.amazonaws.com) delivers reports only under the prefix.
            // The Kiro console destination must be s3://<bucket>/<prefix> to match.
            Sid: 'KiroLogsWrite',
            Effect: 'Allow',
            Principal: { Service: 'q.amazonaws.com' },
            Action: 's3:PutObject',
            Resource: `${kiroArn}/${kiro.prefix}*`,
            Condition: {
              StringEquals: { 'aws:SourceAccount': this.account },
              ArnLike: {
                'aws:SourceArn': `arn:${this.partition}:codewhisperer:${kiro.kiroProfileRegion}:${this.account}:*`,
              },
            },
          },
          denyInsecureTransport(kiroArn),
        ],
      },
    });
    retain(kiroPolicy, 'KiroReportBucketPolicy');

    // ---------- CID template bucket ----------
    const templateBucket = new s3.CfnBucket(this, 'CidTemplateBucket', bucketProps(tpl, hardening));
    blockSseC(templateBucket);
    retain(templateBucket, 'CidTemplateBucket');

    if (hardening.templateBucketTlsOnlyPolicy) {
      // Created by this stack (not imported). CloudFormation fetches templates over HTTPS,
      // so denying plain HTTP does not affect CidDataCollectionStack updates.
      const tplPolicy = new s3.CfnBucketPolicy(this, 'CidTemplateBucketPolicy', {
        bucket: templateBucket.ref,
        policyDocument: {
          Version: '2012-10-17',
          Statement: [denyInsecureTransport(`arn:${this.partition}:s3:::${tpl.name}`)],
        },
      });
      retain(tplPolicy, 'CidTemplateBucketPolicy');
    }

    new CfnOutput(this, 'KiroReportBucketName', {
      value: kiroBucket.ref,
      description: `Use as KiroSourceBuckets in CidDataCollectionStack; Kiro destination is s3://<this>/${kiro.prefix}`,
    });
    new CfnOutput(this, 'CidTemplateBucketName', {
      value: templateBucket.ref,
      description: 'Use as CFNSourceBucket in CidDataCollectionStack',
    });
  }
}

function bucketProps(b: BucketConfig, hardening: KiroBucketsConfig['hardening']): s3.CfnBucketProps {
  const tags = Object.entries(b.tags ?? {}).map(([key, value]) => ({ key, value }));
  return {
    bucketName: b.name,
    bucketEncryption: {
      serverSideEncryptionConfiguration: [
        { serverSideEncryptionByDefault: { sseAlgorithm: 'AES256' }, bucketKeyEnabled: b.bucketKeyEnabled },
      ],
    },
    publicAccessBlockConfiguration: {
      blockPublicAcls: true,
      ignorePublicAcls: true,
      blockPublicPolicy: true,
      restrictPublicBuckets: true,
    },
    ownershipControls: { rules: [{ objectOwnership: 'BucketOwnerEnforced' }] },
    ...(tags.length ? { tags } : {}),
    ...(hardening.versioning
      ? {
          versioningConfiguration: { status: 'Enabled' },
          lifecycleConfiguration: {
            rules: [
              {
                id: 'ExpireNoncurrentVersions',
                status: 'Enabled',
                noncurrentVersionExpiration: { noncurrentDays: hardening.noncurrentVersionExpirationDays },
                abortIncompleteMultipartUpload: { daysAfterInitiation: 7 },
              },
              {
                id: 'RemoveExpiredDeleteMarkers',
                status: 'Enabled',
                expiredObjectDeleteMarker: true,
              },
            ],
          },
        }
      : {}),
  };
}

function denyInsecureTransport(bucketArn: string) {
  return {
    Sid: 'DenyInsecureTransport',
    Effect: 'Deny',
    Principal: '*',
    Action: 's3:*',
    Resource: [bucketArn, `${bucketArn}/*`],
    Condition: { Bool: { 'aws:SecureTransport': 'false' } },
  };
}

/** Retain on stack delete and on replacement, and pin the logical ID used by the import mapping. */
function retain(resource: s3.CfnBucket | s3.CfnBucketPolicy, logicalId: string): void {
  resource.applyRemovalPolicy(RemovalPolicy.RETAIN);
  resource.overrideLogicalId(logicalId);
}

/**
 * New buckets block SSE-C uploads (BlockedEncryptionTypes: [SSE-C]). The property is in the
 * CloudFormation schema; it is set with an override so this works whether or not the pinned
 * aws-cdk-lib version exposes it as a typed prop.
 */
function blockSseC(bucket: s3.CfnBucket): void {
  bucket.addPropertyOverride(
    'BucketEncryption.ServerSideEncryptionConfiguration.0.BlockedEncryptionTypes',
    { EncryptionType: ['SSE-C'] },
  );
}
