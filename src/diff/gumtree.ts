// GumTree-style AST diff algorithm
// Produces edit scripts: insert, delete, move, update, align

import { ASTNode } from '../parsers/tree-sitter';

export type EditType = 'insert' | 'delete' | 'move' | 'update' | 'align';

export interface EditAction {
  type: EditType;
  node: ASTNode;
  /** For update: new node. For move: new parent position */
  newNode?: ASTNode;
  /** Classification */
  structural: boolean;
}

/** Flatten AST to list of nodes (pre-order) */
function flatten(node: ASTNode): ASTNode[] {
  const result: ASTNode[] = [node];
  for (const child of node.children) {
    result.push(...flatten(child));
  }
  return result;
}

/** Hash a node by type + structure (ignoring text for cosmetic detection) */
function structuralHash(node: ASTNode): string {
  const childHashes = node.children.map(structuralHash).join(',');
  return `${node.type}(${childHashes})`;
}

/** Hash including text content */
function contentHash(node: ASTNode): string {
  if (node.children.length === 0) return `${node.type}:${node.text}`;
  const childHashes = node.children.map(contentHash).join(',');
  return `${node.type}(${childHashes})`;
}

// Cosmetic node types (whitespace, comments, formatting)
const COSMETIC_TYPES = new Set([
  'comment', 'line_comment', 'block_comment', 'string_content',
  'template_string', 'ERROR', ';', ',', '{', '}', '(', ')', '[', ']',
  'newline', 'indent', 'dedent', 'NEWLINE', 'INDENT', 'DEDENT',
]);

// Structural node types (control flow, declarations)
const STRUCTURAL_TYPES = new Set([
  'if_statement', 'else_clause', 'for_statement', 'while_statement',
  'try_statement', 'catch_clause', 'throw_statement', 'return_statement',
  'function_declaration', 'method_definition', 'arrow_function',
  'class_declaration', 'variable_declaration', 'assignment_expression',
  'binary_expression', 'call_expression', 'member_expression',
  'conditional_expression', 'switch_statement', 'case_clause',
  'for_in_statement', 'for_of_statement', 'yield_expression',
  'await_expression', 'new_expression', 'delete_expression',
  'typeof_expression', 'void_expression',
  // Python
  'if_statement', 'elif_clause', 'else_clause', 'for_statement',
  'while_statement', 'try_statement', 'except_clause', 'raise_statement',
  'with_statement', 'assert_statement', 'function_definition',
  'class_definition', 'assignment', 'augmented_assignment',
]);

function isCosmetic(node: ASTNode): boolean {
  return COSMETIC_TYPES.has(node.type);
}

function isStructural(node: ASTNode): boolean {
  return STRUCTURAL_TYPES.has(node.type);
}

/** Check if a change is just a rename (same structure, different identifier text) */
export function isRename(oldNode: ASTNode, newNode: ASTNode): boolean {
  if (oldNode.type !== newNode.type) return false;
  if (structuralHash(oldNode) !== structuralHash(newNode)) return false;
  // Same structure but different text = rename
  if (contentHash(oldNode) !== contentHash(newNode)) {
    // Check if only identifier nodes differ
    const oldIds = flatten(oldNode).filter(n => n.type === 'identifier' || n.type === 'property_identifier');
    const newIds = flatten(newNode).filter(n => n.type === 'identifier' || n.type === 'property_identifier');
    if (oldIds.length === newIds.length && oldIds.length > 0) {
      const oldTexts = new Set(oldIds.map(n => n.text));
      const newTexts = new Set(newIds.map(n => n.text));
      // If different identifier texts but same count, it's a rename
      if (oldTexts.size === newTexts.size) return true;
    }
  }
  return false;
}

/** Classify if edit is structural or cosmetic */
function classifyEdit(action: EditAction): boolean {
  const node = action.node;

  // Whitespace-only or comment changes are cosmetic
  if (isCosmetic(node)) return false;

  // Updates where only whitespace/formatting changed
  if (action.type === 'update' && action.newNode) {
    if (node.text.replace(/\s+/g, '') === action.newNode.text.replace(/\s+/g, '')) {
      return false; // whitespace-only change
    }
    if (isRename(node, action.newNode)) return false;
  }

  // Structural types are always structural
  if (isStructural(node)) return true;

  // Default: leaf text changes on identifiers could be renames (cosmetic)
  if (action.type === 'update' && (node.type === 'identifier' || node.type === 'property_identifier')) {
    return false; // isolated identifier rename
  }

  return true;
}

/** Top-down matching phase: match identical subtrees */
function matchTopDown(src: ASTNode[], dst: ASTNode[]): Map<number, number> {
  const matches = new Map<number, number>();
  const dstUsed = new Set<number>();

  // Build content hash index for dst
  const dstByHash = new Map<string, ASTNode[]>();
  for (const d of dst) {
    const h = contentHash(d);
    if (!dstByHash.has(h)) dstByHash.set(h, []);
    dstByHash.get(h)!.push(d);
  }

  // Match from largest subtrees first (pre-order = parents before children)
  for (const s of src) {
    const h = contentHash(s);
    const candidates = dstByHash.get(h) || [];
    for (const c of candidates) {
      if (!dstUsed.has(c.id) && s.type === c.type) {
        matches.set(s.id, c.id);
        dstUsed.add(c.id);
        // Also match all descendants
        const sFlat = flatten(s);
        const cFlat = flatten(c);
        for (let i = 1; i < Math.min(sFlat.length, cFlat.length); i++) {
          if (!matches.has(sFlat[i].id) && !dstUsed.has(cFlat[i].id)) {
            matches.set(sFlat[i].id, cFlat[i].id);
            dstUsed.add(cFlat[i].id);
          }
        }
        break;
      }
    }
  }

  return matches;
}

/** Bottom-up matching: match parents of matched nodes */
function matchBottomUp(src: ASTNode[], dst: ASTNode[], matches: Map<number, number>): void {
  const dstUsed = new Set(matches.values());
  const dstById = new Map<number, ASTNode>();
  for (const d of dst) dstById.set(d.id, d);

  // Reverse order (leaves first)
  for (let i = src.length - 1; i >= 0; i--) {
    const s = src[i];
    if (matches.has(s.id)) continue;
    if (s.children.length === 0) continue;

    // Find most common dst parent among matched children
    const parentCounts = new Map<number, number>();
    for (const child of s.children) {
      const matchedId = matches.get(child.id);
      if (matchedId !== undefined) {
        const dstNode = dstById.get(matchedId);
        if (dstNode?.parent) {
          const pid = dstNode.parent.id;
          parentCounts.set(pid, (parentCounts.get(pid) || 0) + 1);
        }
      }
    }

    let bestParent: number | undefined;
    let bestCount = 0;
    for (const [pid, count] of parentCounts) {
      if (count > bestCount && !dstUsed.has(pid)) {
        bestParent = pid;
        bestCount = count;
      }
    }

    if (bestParent !== undefined && s.type === dstById.get(bestParent)?.type) {
      matches.set(s.id, bestParent);
      dstUsed.add(bestParent);
    }
  }
}

/** Generate edit script from matches */
function generateEditScript(
  srcNodes: ASTNode[],
  dstNodes: ASTNode[],
  matches: Map<number, number>
): EditAction[] {
  const actions: EditAction[] = [];
  const srcById = new Map<number, ASTNode>();
  const dstById = new Map<number, ASTNode>();
  for (const s of srcNodes) srcById.set(s.id, s);
  for (const d of dstNodes) dstById.set(d.id, d);

  const reverseMatches = new Map<number, number>();
  for (const [s, d] of matches) reverseMatches.set(d, s);

  // Deletes: src nodes with no match
  for (const s of srcNodes) {
    if (!matches.has(s.id)) {
      const action: EditAction = { type: 'delete', node: s, structural: false };
      action.structural = classifyEdit(action);
      actions.push(action);
    }
  }

  // Inserts: dst nodes with no reverse match
  for (const d of dstNodes) {
    if (!reverseMatches.has(d.id)) {
      const action: EditAction = { type: 'insert', node: d, structural: false };
      action.structural = classifyEdit(action);
      actions.push(action);
    }
  }

  // Updates: matched nodes with different text
  for (const [sid, did] of matches) {
    const s = srcById.get(sid)!;
    const d = dstById.get(did)!;
    if (s.text !== d.text) {
      const action: EditAction = { type: 'update', node: s, newNode: d, structural: false };
      action.structural = classifyEdit(action);
      actions.push(action);
    }
  }

  return actions;
}

export interface DiffResult {
  actions: EditAction[];
  structural: EditAction[];
  cosmetic: EditAction[];
  renames: number;
  formatting: number;
  whitespace: number;
}

/** Main diff function: compare two ASTs using GumTree-style algorithm */
export function diffASTs(src: ASTNode, dst: ASTNode): DiffResult {
  const srcNodes = flatten(src);
  const dstNodes = flatten(dst);

  // Phase 1: Top-down matching
  const matches = matchTopDown(srcNodes, dstNodes);

  // Phase 2: Bottom-up matching
  matchBottomUp(srcNodes, dstNodes, matches);

  // Phase 3: Generate edit script
  const actions = generateEditScript(srcNodes, dstNodes, matches);

  const structural = actions.filter(a => a.structural);
  const cosmetic = actions.filter(a => !a.structural);

  // Count cosmetic subcategories
  let renames = 0, formatting = 0, whitespace = 0;
  for (const a of cosmetic) {
    if (a.type === 'update' && a.newNode && isRename(a.node, a.newNode)) {
      renames++;
    } else if (a.type === 'update' && a.newNode &&
      a.node.text.replace(/\s+/g, '') === a.newNode.text.replace(/\s+/g, '')) {
      whitespace++;
    } else if (isCosmetic(a.node)) {
      formatting++;
    }
  }

  return { actions, structural, cosmetic, renames, formatting, whitespace };
}
