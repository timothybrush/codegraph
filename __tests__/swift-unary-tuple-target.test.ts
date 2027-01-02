import { existsSync } from 'fs';
import { join } from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract } from '../src/extraction/kernel';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

const kernelBuilt = existsSync(
  process.env.CODEGRAPH_KERNEL_PATH ||
    join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);
const readers = process.env.CODEGRAPH_KERNEL !== '0' && (kernelBuilt || process.env.CODEGRAPH_KERNEL === '1')
  ? ['native', 'wasm'] : ['wasm'];

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

const declarations = `func α() -> Int { 1 }
func β() -> Int { 2 }
func γ(_ number: Int) -> Int { number }
enum Tools { static func α() -> Int { 3 } }
prefix func - (_ callback: () -> Int) -> () -> Int { α }
let handlers = (α, β)
`;

// A caret marks the start of each call in source order. The prefix is part
// of the invocation's span, and columns count UTF-16 units.
const cases = [
  ['let (a, b) = (^β() + ^-(α)(), 0)', 'β', 'α'],
  ['let (a, b) = (2 + ^-(α,)(), 0)', 'α'],
  ['let (a, b) = (3 * ^-(/* 🦊 */ Tools.α, /* tail */)(), 0)', 'Tools.α'],
  ['let (a, b) = (2 + -(α, β)(), 0)'],
  ['let (a, b) = (2 + -(named: α,)(), 0)'],
  ['let (a, b) = (^β() + /* 🦊 ghost() */ ^-(Tools.α)(), 0)', 'β', 'Tools.α'],
  ['let (a, b) = (3 * ^-(γ)(^β()), 0)', 'γ', 'β'],
  ['let (a, b) = (^β() + ^-α(), ^β() + ^(α)())', 'β', 'α', 'β', 'α'],
  ['let (a, b) = (^β() + -(^α()), ^β() + (-α)())', 'β', 'α', 'β'],
  ['let (a, b) = (^β() + (handlers.0)(), 0)', 'β'],
];

describe.each(readers)('Swift grouped calls after a unary operator (%s)', (reader) => {
  it.each(cases)('%s', (marked, ...names) => {
    const filePath = 'main.swift';
    const source = declarations + marked.replaceAll('^', '') + '\n';
    const tree = getParser('swift')!.parse(source)!;
    try {
      expect(tree.rootNode.hasError, tree.rootNode.toString()).toBe(false);
    } finally {
      tree.delete();
    }

    const result = reader === 'native'
      ? tryKernelExtract(filePath, source, 'swift')
      : new TreeSitterExtractor(filePath, source, 'swift').extract();
    expect(result).not.toBeNull();
    expect(result!.errors).toEqual([]);
    const file = result!.nodes.find((node) => node.kind === 'file');
    expect(file).toBeDefined();
    const calls = result!.unresolvedReferences
      .filter((ref) => ref.referenceKind === 'calls')
      .map((ref) => [ref.fromNodeId, ref.referenceName, ref.line, ref.column]);
    const expected = Array.from(marked.matchAll(/\^/g), (match, index) => {
      const before = (declarations + marked.slice(0, match.index)).replaceAll('^', '').split('\n');
      return [file!.id, names[index], before.length, before.at(-1)!.length];
    });
    expect(expected).toHaveLength(names.length);
    expect(calls.sort()).toEqual(expected.sort());
  });
});
