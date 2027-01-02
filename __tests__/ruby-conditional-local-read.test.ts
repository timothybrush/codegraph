import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Node as SyntaxNode } from 'web-tree-sitter';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

function calls(lines: string[], eol = '\n') {
  const result = extractFromSource('relay.rb', [...lines, ''].join(eol), 'ruby');
  const owners = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
  expect(result.errors).toEqual([]);
  return result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls')
    .map((ref) => [owners.get(ref.fromNodeId), ref.referenceName, ref.line, ref.column]);
}

describe.each([
  { ending: 'LF', eol: '\n' },
  { ending: 'CRLF', eol: '\r\n' },
])('Ruby local reads in a block after an ordinary append ($ending)', ({ eol }) => {
  it.each([
    { statement: 'phase = 1; if true; phase; end' },
    { statement: 'if true; bag; end' },
    { statement: 'phase, x = [1,2]; if true; phase; end' },
    { statement: 'for phase in []; end; if true; phase; end' },
    { statement: 'begin; nil; rescue => phase; end; if true; phase; end' },
    { statement: '|phase| if true; phase; end' },
    { statement: 'phase = 1; drive do; phase; end', extra: ['relay', 'drive', 3, 21] },
    { statement: 'if true; phase; end', extra: ['relay', 'phase', 3, 19] },
    { statement: 'phase = 1; if true; phase(); end', extra: ['relay', 'phase', 3, 30] },
    { statement: 'phase = 1; if true; bag.phase; end', extra: ['relay', 'bag.phase', 3, 30] },
  ])('keeps just the calls in $statement', ({ statement, extra }) => {
    expect(calls([
      'def relay(bag)',
      '  bag << "NOTE"',
      `  drive { ${statement}`,
      'NOTE',
      '    pulse',
      '  }',
      '  persist()',
      'end',
    ], eol)).toEqual([
      ['relay', 'drive', 3, 2],
      ...(extra ? [extra] : []),
      ['relay', 'persist', 7, 2],
    ]);
  });
});

it('respects declaration order, shadowing and closed scopes without an append', () => {
  expect(calls([
    'def relay(bag)',
    '  if true; phase; end',
    '  drive do',
    '    phase ||= 1',
    '    tap do |phase|',
    '      if true; phase; end',
    '    end',
    '    if true; phase; else; bag; end',
    '    def nested',
    '      if true; phase; end',
    '    end',
    '  end',
    '  if true; phase; end',
    'end',
  ])).toEqual([
    ['relay', 'phase', 2, 11],
    ['relay', 'drive', 3, 2],
    ['relay', 'tap', 5, 4],
    ['relay::nested', 'phase', 10, 15],
    ['relay', 'phase', 13, 11],
  ]);
});

it('distinguishes a prior call from a read on the right of an assignment', () => {
  expect(calls([
    'def relay',
    '  if true; phase; end',
    '  phase = if true; phase; end',
    '  if true; phase; end',
    '  phase()',
    'end',
  ])).toEqual([['relay', 'phase', 2, 11], ['relay', 'phase', 5, 2]]);
});

it('binds destructured targets but leaves a receiver method callable', () => {
  expect(calls([
    'def relay',
    '  obj.phase, (other, *more) = value()',
    '  if true; phase; other; more; end',
    'end',
  ])).toEqual([
    ['relay', 'obj.phase', 2, 2],
    ['relay', 'value', 2, 30],
    ['relay', 'phase', 3, 11],
  ]);
});

it('separates the names in a method, a lambda and a nested singleton method', () => {
  expect(calls([
    'def relay((a, b), bag: [], **rest)',
    '  if true; a; b; bag; rest; end',
    '  ->(phase) { if true; phase; end }',
    '  def self.nested(phase)',
    '    if true; phase; else; bag; end',
    '  end',
    '  if true; phase; end',
    'end',
  ])).toEqual([['relay::nested', 'bag', 5, 26], ['relay', 'phase', 7, 11]]);
});

it('checks the local at the heredoc opener, before the block closes', () => {
  expect(calls([
    'def relay',
    '  tap { phase = 1; echo(<<~DOC) }',
    '  #{if true; phase; end}',
    '  DOC',
    '  if true; phase; end',
    'end',
  ])).toEqual([
    ['relay', 'tap', 2, 2],
    ['relay', 'echo', 2, 19],
    ['relay', 'phase', 5, 11],
  ]);
});

describe.each([
  { suffix: 'alone', tail: [] },
  { suffix: 'with an unrelated heredoc', tail: ['def other', '  <<~DOC', 'text', 'DOC', 'end'] },
  { suffix: 'with an unrelated capture', tail: ['def other', '  /(?<word>x)/ =~ "x"', 'end'] },
])('Ruby locals assigned in method defaults $suffix', ({ tail }) => {
  it('keeps positional and keyword assignments in the method', () => {
    expect(calls([
      'def relay(a = (pulse = 1), b: (step ||= 2))',
      '  if ready; pulse; else; step; end',
      '  pulse()',
      'end',
      'def sibling',
      '  if ready; pulse; end',
      'end',
      ...tail,
    ])).toEqual([['relay', 'pulse', 3, 2], ['sibling', 'pulse', 6, 12]]);
  });

  it('shares nested singleton defaults with the body in declaration order', () => {
    expect(calls([
      'def outer',
      '  def self.nested(a = (if ready; pulse; end),',
      '                  b = (pulse = 1),',
      '                  c = (if ready; pulse; end))',
      '    if ready; pulse; end',
      '    pulse()',
      '  end',
      '  if ready; pulse; end',
      'end',
      ...tail,
    ])).toEqual([
      ['outer::nested', 'pulse', 2, 33],
      ['outer::nested', 'pulse', 6, 4],
      ['outer', 'pulse', 8, 12],
    ]);
  });

  it('keeps the singleton receiver in the enclosing scope', () => {
    expect(calls([
      'def outer',
      '  def (if ready; pulse; end).nested(a = (pulse = 1))',
      '    if ready; pulse; end',
      '  end',
      '  if ready; pulse; end',
      'end',
      ...tail,
    ])).toEqual([['outer', 'pulse', 2, 17], ['outer', 'pulse', 5, 12]]);
  });

  it.each(['pulse()', 'tap { pulse = 1 }', '-> { pulse = 1 }', 'obj.pulse = 1'])(
    'keeps a body call after a default containing %s',
    (value) => {
      expect(calls([
        `def relay(a = (${value}))`,
        '  if ready; pulse; end',
        'end',
        ...tail,
      ])).toEqual([['relay', 'pulse', 2, 12]]);
    },
  );
});

it('checks default assignments only for methods with bare reads, at most once per method', () => {
  const source = [
    ...Array.from({ length: 32 }, (_, i) =>
      `def unused${i}(arg = (pulse = 1)); emit(arg); end`),
    'def relay(arg = (pulse = 1))',
    '  tap do',
    '    if ready; pulse; end',
    '  end',
    '  if ready; pulse; pulse; other; end',
    'end',
    '',
  ].join('\n');
  // Count parser calls directly, even when the native kernel is installed.
  const field = SyntaxNode.prototype.childForFieldName;
  let targets = 0;
  const spy = vi.spyOn(SyntaxNode.prototype, 'childForFieldName').mockImplementation(function (this: SyntaxNode, name) {
    if (name === 'left' && this.type === 'assignment') targets++;
    return field.call(this, name);
  });
  try {
    const result = new TreeSitterExtractor('relay.rb', source, 'ruby').extract();
    expect(result.errors).toEqual([]);
    expect(result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls')
      .map((ref) => ref.referenceName)).toEqual([...Array(32).fill('emit'), 'tap', 'other']);
    expect(targets).toBeLessThanOrEqual(1);
  } finally {
    spy.mockRestore();
  }
});

it('does not walk the file a second time to relocate heredocs for ordinary appends', () => {
  const visits = vi.spyOn(SyntaxNode.prototype, 'namedChildren', 'get');
  try {
    function countVisits(operator: string) {
      const source = `def relay(bag, value = 1)
  bag ${operator} value
  if ready; bag; else; emit(); end
end
`;
      visits.mockClear();
      const result = new TreeSitterExtractor('relay.rb', source, 'ruby').extract();
      expect(result.errors).toEqual([]);
      expect(result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls')
        .map((ref) => ref.referenceName)).toEqual(['emit']);
      return visits.mock.calls.length;
    }

    expect(countVisits('<<')).toBeLessThanOrEqual(countVisits('+'));
  } finally {
    visits.mockRestore();
  }
});
