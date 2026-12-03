import { strict as assert } from 'node:assert'
import test from 'node:test'
import { parseInline, parseMarkdown } from '../src/assistant/chat/markdown.ts'

const text = (value: string) => ({ type: 'text', text: value })

test('bold, italic and inline code', () => {
  assert.deepEqual(parseInline('a **bold** and *it* or _it_ with `code`'), [
    text('a '),
    { type: 'strong', children: [text('bold')] },
    text(' and '),
    { type: 'em', children: [text('it')] },
    text(' or '),
    { type: 'em', children: [text('it')] },
    text(' with '),
    { type: 'code', text: 'code' },
  ])
  assert.deepEqual(parseInline('***both***'), [
    { type: 'strong', children: [{ type: 'em', children: [text('both')] }] },
  ])
  assert.deepEqual(parseInline('*a **b** c*'), [
    { type: 'em', children: [text('a '), { type: 'strong', children: [text('b')] }, text(' c')] },
  ])
})

test('WGSL names, arithmetic and code spans stay literal', () => {
  assert.deepEqual(parseInline('cell.slope_mean_deg and relief_5km_m'), [text('cell.slope_mean_deg and relief_5km_m')])
  assert.deepEqual(parseInline('2 * 3 * 4'), [text('2 * 3 * 4')])
  assert.deepEqual(parseInline('`a * b **c**`'), [{ type: 'code', text: 'a * b **c**' }])
  assert.deepEqual(parseInline('`` a ` b ``'), [{ type: 'code', text: 'a ` b' }])
  assert.deepEqual(parseInline('\\*not italic\\*'), [text('*not italic*')])
})

test('text still streaming in stays readable', () => {
  assert.deepEqual(parseInline('**Best sc'), [text('**Best sc')])
  assert.deepEqual(parseInline('see `run_sh'), [text('see `run_sh')])
  assert.deepEqual(parseMarkdown('Here:\n```wgsl\nfn score('), [
    { type: 'paragraph', children: [text('Here:')] },
    { type: 'code', language: 'wgsl', text: 'fn score(' },
  ])
})

test('links keep their text; HTML is never interpreted', () => {
  assert.deepEqual(parseInline('see [the docs](https://example.com/a_(b)) now'), [text('see the docs now')])
  assert.deepEqual(parseInline('<img src=x onerror=alert(1)> <b>hi</b>'), [
    text('<img src=x onerror=alert(1)> <b>hi</b>'),
  ])
})

test('paragraphs keep line breaks and split on blank lines', () => {
  assert.deepEqual(parseMarkdown('one\ntwo\n\nthree'), [
    { type: 'paragraph', children: [text('one'), { type: 'break' }, text('two')] },
    { type: 'paragraph', children: [text('three')] },
  ])
})

test('headings, rules, quotes and fenced code', () => {
  assert.deepEqual(parseMarkdown('## Results ##\n---\n> quoted **bit**\n> more\n\n~~~\n**raw** <b>\n~~~'), [
    { type: 'heading', level: 2, children: [text('Results')] },
    { type: 'rule' },
    {
      type: 'quote',
      children: [
        {
          type: 'paragraph',
          children: [text('quoted '), { type: 'strong', children: [text('bit')] }, { type: 'break' }, text('more')],
        },
      ],
    },
    { type: 'code', language: '', text: '**raw** <b>' },
  ])
})

test('lists: ordered with a start, continuation lines, loose items and a change of kind', () => {
  assert.deepEqual(parseMarkdown('3. first\n   still first\n\n4. second\n- bullet'), [
    {
      type: 'list',
      ordered: true,
      start: 3,
      items: [{ children: [text('first'), { type: 'break' }, text('still first')] }, { children: [text('second')] }],
    },
    { type: 'list', ordered: false, start: 1, items: [{ children: [text('bullet')] }] },
  ])
})

test('a real reply: bold label with a nested numbered list of places', () => {
  const reply = [
    '- **Best score:** `1.0`',
    '- **Top 3 places:**',
    '  1. `27.068, -113.897` — score `1.0`',
    '  2. `38.579, -118.555` — score `1.0`',
    '',
    'Want place names?',
  ].join('\n')
  assert.deepEqual(parseMarkdown(reply), [
    {
      type: 'list',
      ordered: false,
      start: 1,
      items: [
        {
          children: [{ type: 'strong', children: [text('Best score:')] }, text(' '), { type: 'code', text: '1.0' }],
        },
        {
          children: [{ type: 'strong', children: [text('Top 3 places:')] }],
          sublist: {
            type: 'list',
            ordered: true,
            start: 1,
            items: [
              {
                children: [
                  { type: 'code', text: '27.068, -113.897' },
                  text(' — score '),
                  { type: 'code', text: '1.0' },
                ],
              },
              {
                children: [
                  { type: 'code', text: '38.579, -118.555' },
                  text(' — score '),
                  { type: 'code', text: '1.0' },
                ],
              },
            ],
          },
        },
      ],
    },
    { type: 'paragraph', children: [text('Want place names?')] },
  ])
})
