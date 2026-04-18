// Main analysis engine — ties together parsing, diffing, and data flow analysis

import * as fs from 'fs';
import * as path from 'path';
import { parseFile, SUPPORTED_EXTENSIONS, ASTNode } from './parsers/tree-sitter';
import { diffASTs, DiffResult, EditAction } from './diff/gumtree';
import { analyzeDataFlow, DataFlowIssue, cyclomaticComplexity, fanOut } from './analysis/dataflow';

export interface StructuralChange {
  file: string;
  line: number;
  type: string;
  risk: 'high' | 'medium' | 'low';
  description: string;
}

export interface AnalysisResult {
  summary: {
    structural: number;
    cosmetic: number;
    risk_score: number;
  };
  structural_changes: StructuralChange[];
  cosmetic_changes: {
    renames: number;
    formatting: number;
    whitespace: number;
  };
  files_analyzed: number;
  data_flow_issues: DataFlowIssue[];
}

/** Compute risk score (0-100) based on structural changes, complexity, and fan-out */
function computeRiskScore(
  structuralChanges: StructuralChange[],
  dataFlowIssues: DataFlowIssue[],
  complexityDelta: number,
  totalFanOut: number
): number {
  let score = 0;

  // Base score from structural change count
  score += Math.min(structuralChanges.length * 10, 40);

  // Data flow issues
  for (const issue of dataFlowIssues) {
    if (issue.risk === 'high') score += 15;
    else if (issue.risk === 'medium') score += 8;
    else score += 3;
  }

  // Complexity delta
  score += Math.min(Math.abs(complexityDelta) * 3, 20);

  // Fan-out
  score += Math.min(totalFanOut, 10);

  return Math.min(score, 100);
}

/** Diff a single file pair */
export function diffFile(fileA: string, fileB: string): AnalysisResult {
  const srcCode = fs.readFileSync(fileA, 'utf-8');
  const dstCode = fs.readFileSync(fileB, 'utf-8');

  const srcAST = parseFile(fileA, srcCode);
  const dstAST = parseFile(fileB, dstCode);

  if (!srcAST || !dstAST) {
    return {
      summary: { structural: 0, cosmetic: 0, risk_score: 0 },
      structural_changes: [],
      cosmetic_changes: { renames: 0, formatting: 0, whitespace: 0 },
      files_analyzed: 1,
      data_flow_issues: [],
    };
  }

  const diff = diffASTs(srcAST, dstAST);
  const dataFlowIssues = analyzeDataFlow(dstAST);

  const structuralChanges: StructuralChange[] = diff.structural.map(a => ({
    file: path.basename(fileB),
    line: a.node.startPosition.row + 1,
    type: a.type === 'insert' ? 'new_code' :
      a.type === 'delete' ? 'removed_code' :
        dataFlowIssues.some(i => i.line === a.node.startPosition.row + 1) ? 'new_null_path' :
          'modified_logic',
    risk: dataFlowIssues.some(i => i.line === a.node.startPosition.row + 1 && i.risk === 'high') ? 'high' : 'medium',
    description: `${a.type} ${a.node.type} at line ${a.node.startPosition.row + 1}`,
  }));

  const srcComplexity = cyclomaticComplexity(srcAST);
  const dstComplexity = cyclomaticComplexity(dstAST);
  const totalFanOut = fanOut(dstAST);

  const riskScore = computeRiskScore(
    structuralChanges, dataFlowIssues,
    dstComplexity - srcComplexity, totalFanOut
  );

  return {
    summary: {
      structural: diff.structural.length,
      cosmetic: diff.cosmetic.length,
      risk_score: riskScore,
    },
    structural_changes: structuralChanges,
    cosmetic_changes: {
      renames: diff.renames,
      formatting: diff.formatting,
      whitespace: diff.whitespace,
    },
    files_analyzed: 1,
    data_flow_issues: dataFlowIssues,
  };
}

/** Walk a directory and collect supported files */
function walkDir(dir: string): string[] {
  const files: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      files.push(...walkDir(fullPath));
    } else if (SUPPORTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      files.push(fullPath);
    }
  }
  return files;
}

/** Analyze diff between two directories */
export function analyzeDiff(beforeDir: string, afterDir: string): AnalysisResult {
  const afterFiles = walkDir(afterDir);
  const result: AnalysisResult = {
    summary: { structural: 0, cosmetic: 0, risk_score: 0 },
    structural_changes: [],
    cosmetic_changes: { renames: 0, formatting: 0, whitespace: 0 },
    files_analyzed: 0,
    data_flow_issues: [],
  };

  let totalComplexityDelta = 0;
  let totalFanOut = 0;

  for (const afterFile of afterFiles) {
    const relPath = path.relative(afterDir, afterFile);
    const beforeFile = path.join(beforeDir, relPath);

    if (!fs.existsSync(beforeFile)) {
      // New file — analyze for data flow issues
      const code = fs.readFileSync(afterFile, 'utf-8');
      const ast = parseFile(afterFile, code);
      if (ast) {
        const issues = analyzeDataFlow(ast);
        result.data_flow_issues.push(...issues);
        result.structural_changes.push({
          file: relPath,
          line: 1,
          type: 'new_file',
          risk: issues.some(i => i.risk === 'high') ? 'high' : 'low',
          description: `New file: ${relPath}`,
        });
        result.summary.structural++;
      }
      result.files_analyzed++;
      continue;
    }

    const srcCode = fs.readFileSync(beforeFile, 'utf-8');
    const dstCode = fs.readFileSync(afterFile, 'utf-8');

    // Skip identical files
    if (srcCode === dstCode) continue;

    const srcAST = parseFile(beforeFile, srcCode);
    const dstAST = parseFile(afterFile, dstCode);

    if (!srcAST || !dstAST) continue;

    const diff = diffASTs(srcAST, dstAST);
    const issues = analyzeDataFlow(dstAST);

    result.summary.structural += diff.structural.length;
    result.summary.cosmetic += diff.cosmetic.length;
    result.cosmetic_changes.renames += diff.renames;
    result.cosmetic_changes.formatting += diff.formatting;
    result.cosmetic_changes.whitespace += diff.whitespace;
    result.data_flow_issues.push(...issues);

    for (const a of diff.structural) {
      result.structural_changes.push({
        file: relPath,
        line: a.node.startPosition.row + 1,
        type: a.type === 'insert' ? 'new_code' :
          a.type === 'delete' ? 'removed_code' :
            issues.some(i => i.line === a.node.startPosition.row + 1) ? 'new_null_path' :
              'modified_logic',
        risk: issues.some(i => i.line === a.node.startPosition.row + 1 && i.risk === 'high') ? 'high' : 'medium',
        description: `${a.type} ${a.node.type} at line ${a.node.startPosition.row + 1}`,
      });
    }

    totalComplexityDelta += cyclomaticComplexity(dstAST) - cyclomaticComplexity(srcAST);
    totalFanOut += fanOut(dstAST);
    result.files_analyzed++;
  }

  // Check for deleted files
  const beforeFiles = walkDir(beforeDir);
  for (const beforeFile of beforeFiles) {
    const relPath = path.relative(beforeDir, beforeFile);
    const afterFile = path.join(afterDir, relPath);
    if (!fs.existsSync(afterFile)) {
      result.structural_changes.push({
        file: relPath,
        line: 0,
        type: 'deleted_file',
        risk: 'medium',
        description: `Deleted file: ${relPath}`,
      });
      result.summary.structural++;
      result.files_analyzed++;
    }
  }

  result.summary.risk_score = computeRiskScore(
    result.structural_changes, result.data_flow_issues,
    totalComplexityDelta, totalFanOut
  );

  return result;
}

// Re-exports
export { parseFile } from './parsers/tree-sitter';
export { diffASTs, DiffResult, EditAction, isRename } from './diff/gumtree';
export { analyzeDataFlow, analyzeFunction, cyclomaticComplexity, fanOut, DataFlowIssue } from './analysis/dataflow';
