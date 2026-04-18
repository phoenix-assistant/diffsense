// Tree-sitter AST parser for JS/TS/Python
import Parser from 'tree-sitter';
import JavaScript from 'tree-sitter-javascript';
import TypeScript from 'tree-sitter-typescript';
import Python from 'tree-sitter-python';
import * as path from 'path';

const { typescript: TS, tsx: TSX } = TypeScript;

const LANG_MAP: Record<string, any> = {
  '.js': JavaScript,
  '.jsx': JavaScript,
  '.ts': TS,
  '.tsx': TSX,
  '.py': Python,
};

export const SUPPORTED_EXTENSIONS = new Set(Object.keys(LANG_MAP));

export interface ASTNode {
  id: number;
  type: string;
  text: string;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
  children: ASTNode[];
  fieldName?: string;
  parent?: ASTNode;
}

let nextId = 0;

function convertNode(node: Parser.SyntaxNode, parent?: ASTNode): ASTNode {
  const ast: ASTNode = {
    id: nextId++,
    type: node.type,
    text: node.text,
    startPosition: node.startPosition,
    endPosition: node.endPosition,
    children: [],
    parent,
  };
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)!;
    ast.children.push(convertNode(child, ast));
  }
  return ast;
}

export function parseFile(filePath: string, source: string): ASTNode | null {
  const ext = path.extname(filePath).toLowerCase();
  const lang = LANG_MAP[ext];
  if (!lang) return null;

  const parser = new Parser();
  parser.setLanguage(lang);
  nextId = 0;
  const tree = parser.parse(source);
  return convertNode(tree.rootNode);
}

export function getLanguageForExt(ext: string): any {
  return LANG_MAP[ext] || null;
}
