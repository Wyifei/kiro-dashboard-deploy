#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { loadConfig } from '../lib/config.ts';
import { KiroBucketsStack } from '../lib/kiro-buckets-stack.ts';

const app = new App();

// Account-specific values live in config.json (gitignored). Use -c config=<file> for another file.
const config = loadConfig(app.node.tryGetContext('config') ?? 'config.json');

new KiroBucketsStack(app, 'CidKiroBuckets', {
  stackName: 'CID-Kiro-Buckets',
  description: 'Kiro user activity report bucket and CID template bucket (imported, retained on delete)',
  env: { account: config.account, region: config.region },
  terminationProtection: true,
  config,
});
