#!/usr/bin/env node
// DiffSense CLI

import { analyzeDiff, diffFile } from '../index';

const args = process.argv.slice(2);
const command = args[0];

function usage() {
  console.log(`
DiffSense — Semantic Diff & Program Analysis

Usage:
  diffsense analyze <before-dir> <after-dir>   Compare two directory trees
  diffsense diff <file-a> <file-b>             Compare two files
  diffsense --help                             Show this help

Options:
  --json       Output raw JSON (default)
  --summary    Output summary only
  --verbose    Include data flow details
`);
  process.exit(0);
}

if (!command || command === '--help' || command === '-h') {
  usage();
}

const flags = new Set(args.filter(a => a.startsWith('--')));
const positional = args.filter(a => !a.startsWith('--'));

try {
  let result;

  if (positional[0] === 'analyze') {
    if (positional.length < 3) {
      console.error('Usage: diffsense analyze <before-dir> <after-dir>');
      process.exit(1);
    }
    result = analyzeDiff(positional[1], positional[2]);
  } else if (positional[0] === 'diff') {
    if (positional.length < 3) {
      console.error('Usage: diffsense diff <file-a> <file-b>');
      process.exit(1);
    }
    result = diffFile(positional[1], positional[2]);
  } else {
    console.error(`Unknown command: ${positional[0]}`);
    usage();
  }

  if (flags.has('--summary')) {
    console.log(`Structural changes: ${result!.summary.structural}`);
    console.log(`Cosmetic changes: ${result!.summary.cosmetic}`);
    console.log(`Risk score: ${result!.summary.risk_score}/100`);
    if (result!.data_flow_issues.length > 0) {
      console.log(`\nData flow issues: ${result!.data_flow_issues.length}`);
      for (const issue of result!.data_flow_issues) {
        console.log(`  [${issue.risk.toUpperCase()}] ${issue.description}`);
      }
    }
  } else {
    const output = flags.has('--verbose') ? result : {
      summary: result!.summary,
      structural_changes: result!.structural_changes,
      cosmetic_changes: result!.cosmetic_changes,
    };
    console.log(JSON.stringify(output, null, 2));
  }
} catch (err: any) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
