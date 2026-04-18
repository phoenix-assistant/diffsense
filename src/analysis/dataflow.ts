// Data flow analysis on changed functions
// Traces variable definitions to uses, finds unchecked null paths

import { ASTNode } from '../parsers/tree-sitter';

export interface DataFlowIssue {
  type: 'new_null_path' | 'unchecked_return' | 'type_mismatch' | 'undefined_variable' | 'missing_error_handler';
  line: number;
  description: string;
  risk: 'high' | 'medium' | 'low';
  variable?: string;
}

/** Flatten AST */
function flatten(node: ASTNode): ASTNode[] {
  const result: ASTNode[] = [node];
  for (const child of node.children) result.push(...flatten(child));
  return result;
}

/** Find all variable definitions in a subtree */
function findDefinitions(node: ASTNode): Map<string, ASTNode[]> {
  const defs = new Map<string, ASTNode[]>();
  const nodes = flatten(node);

  for (const n of nodes) {
    // Variable declarations
    if (n.type === 'variable_declarator' || n.type === 'assignment') {
      const nameNode = n.children.find(c =>
        c.type === 'identifier' || c.type === 'property_identifier'
      );
      if (nameNode) {
        if (!defs.has(nameNode.text)) defs.set(nameNode.text, []);
        defs.get(nameNode.text)!.push(n);
      }
    }
    // Function parameters
    if (n.type === 'formal_parameters' || n.type === 'parameters') {
      for (const param of n.children) {
        if (param.type === 'identifier' || param.type === 'required_parameter' || param.type === 'optional_parameter') {
          const name = param.type === 'identifier' ? param.text : param.children.find(c => c.type === 'identifier')?.text;
          if (name) {
            if (!defs.has(name)) defs.set(name, []);
            defs.get(name)!.push(param);
          }
        }
      }
    }
  }

  return defs;
}

/** Find all variable uses (reads) */
function findUses(node: ASTNode): Map<string, ASTNode[]> {
  const uses = new Map<string, ASTNode[]>();
  const nodes = flatten(node);

  for (const n of nodes) {
    if (n.type === 'identifier' && n.parent) {
      // Skip if this is a definition site
      if (n.parent.type === 'variable_declarator' && n.parent.children[0] === n) continue;
      if (n.parent.type === 'formal_parameters' || n.parent.type === 'parameters') continue;

      if (!uses.has(n.text)) uses.set(n.text, []);
      uses.get(n.text)!.push(n);
    }
  }

  return uses;
}

/** Check if a variable is null-checked before use */
function hasNullCheck(node: ASTNode, varName: string): boolean {
  const nodes = flatten(node);
  for (const n of nodes) {
    if (n.type === 'if_statement' || n.type === 'conditional_expression') {
      const condText = n.children[0]?.text || n.text;
      if (condText.includes(varName) &&
        (condText.includes('null') || condText.includes('undefined') ||
          condText.includes('!') || condText.includes('?'))) {
        return true;
      }
    }
    // Optional chaining
    if (n.type === 'optional_chain_expression' || n.text.includes('?.')) {
      if (n.text.includes(varName)) return true;
    }
  }
  return false;
}

/** Find function/method nodes */
function findFunctions(node: ASTNode): ASTNode[] {
  const fns: ASTNode[] = [];
  const nodes = flatten(node);
  for (const n of nodes) {
    if (['function_declaration', 'method_definition', 'arrow_function',
      'function_definition', 'function_expression'].includes(n.type)) {
      fns.push(n);
    }
  }
  return fns;
}

/** Compute cyclomatic complexity of a function */
export function cyclomaticComplexity(node: ASTNode): number {
  let complexity = 1;
  const nodes = flatten(node);
  const branchTypes = new Set([
    'if_statement', 'elif_clause', 'else_clause',
    'for_statement', 'for_in_statement', 'for_of_statement',
    'while_statement', 'case_clause', 'catch_clause',
    'conditional_expression', '&&', '||', '??',
    'logical_expression',
  ]);

  for (const n of nodes) {
    if (branchTypes.has(n.type)) complexity++;
    if (n.type === 'binary_expression' && (n.text.includes('&&') || n.text.includes('||'))) {
      complexity++;
    }
  }
  return complexity;
}

/** Count fan-out (number of function calls) */
export function fanOut(node: ASTNode): number {
  const nodes = flatten(node);
  return nodes.filter(n => n.type === 'call_expression' || n.type === 'call').length;
}

/** Analyze a new/changed function for data flow issues */
export function analyzeFunction(fn: ASTNode): DataFlowIssue[] {
  const issues: DataFlowIssue[] = [];
  const defs = findDefinitions(fn);
  const uses = findUses(fn);

  // Check for used-but-not-defined variables (within function scope)
  for (const [name, useNodes] of uses) {
    if (!defs.has(name) && !isBuiltin(name)) {
      // Could be from outer scope, skip for now
    }
  }

  // Check for potential null paths
  const nodes = flatten(fn);
  for (const n of nodes) {
    // Member access without null check
    if (n.type === 'member_expression' && !n.text.includes('?.')) {
      const obj = n.children[0];
      if (obj && obj.type === 'identifier') {
        // Check if this variable could be null (optional param, nullable return)
        const defSites = defs.get(obj.text) || [];
        for (const def of defSites) {
          const defText = def.text;
          if (defText.includes('| null') || defText.includes('| undefined') ||
            defText.includes('?:') || defText.includes('?.') ||
            defText.includes('await') || defText.includes('.find(') ||
            defText.includes('.get(')) {
            if (!hasNullCheck(fn, obj.text)) {
              issues.push({
                type: 'new_null_path',
                line: n.startPosition.row + 1,
                description: `'${obj.text}' may be null/undefined but is accessed without null check at line ${n.startPosition.row + 1}`,
                risk: 'high',
                variable: obj.text,
              });
            }
          }
        }
      }
    }

    // Return without value in non-void function
    if (n.type === 'return_statement' && n.children.length <= 1) {
      // Check if sibling returns have values
      const parentNodes = flatten(fn).filter(p => p.type === 'return_statement');
      const returnsWithValue = parentNodes.filter(r => r.children.length > 1);
      if (returnsWithValue.length > 0 && n.children.length <= 1) {
        issues.push({
          type: 'unchecked_return',
          line: n.startPosition.row + 1,
          description: `Inconsistent return: empty return at line ${n.startPosition.row + 1} while other paths return values`,
          risk: 'medium',
        });
      }
    }

    // Try without catch
    if (n.type === 'try_statement') {
      const hasCatch = n.children.some(c => c.type === 'catch_clause' || c.type === 'except_clause');
      if (!hasCatch) {
        issues.push({
          type: 'missing_error_handler',
          line: n.startPosition.row + 1,
          description: `try block without catch handler at line ${n.startPosition.row + 1}`,
          risk: 'medium',
        });
      }
    }
  }

  return issues;
}

function isBuiltin(name: string): boolean {
  const builtins = new Set([
    'console', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number',
    'Boolean', 'Date', 'RegExp', 'Error', 'Map', 'Set', 'Promise',
    'Symbol', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
    'undefined', 'null', 'NaN', 'Infinity', 'globalThis',
    'require', 'module', 'exports', 'process', '__dirname', '__filename',
    'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
    'print', 'len', 'range', 'enumerate', 'zip', 'map', 'filter',
    'int', 'str', 'float', 'list', 'dict', 'tuple', 'set', 'bool',
    'True', 'False', 'None', 'self', 'cls',
  ]);
  return builtins.has(name);
}

/** Analyze data flow for structural changes */
export function analyzeDataFlow(ast: ASTNode): DataFlowIssue[] {
  const fns = findFunctions(ast);
  const allIssues: DataFlowIssue[] = [];
  for (const fn of fns) {
    allIssues.push(...analyzeFunction(fn));
  }
  return allIssues;
}
