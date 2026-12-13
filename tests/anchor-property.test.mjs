// A property test of anchoring and replacement
// through the real handlers (locate, submit, list, preview, accept) against an independent
// implementation written from the spec's matching rule (Behavior and limits), which works on
// single characters and never on text nodes, so it shares no structure with src/anchor.ts:
// - a block is a paragraph, heading or code block; a run is its characters between inline nodes;
// - occurrences are counted without overlap, in document order, a non-breaking space as a space;
// - replaceable: outside code, extensions and synced blocks, every selected character with the
//   same marks, and every inline comment on all of them or none;
// - the result: the same characters with the same marks everywhere, except the selected ones,
//   replaced by the replacement's characters carrying the selection's marks; nothing else moves;
// - after an edit elsewhere: accepted only if exactly one occurrence has the same 40 characters
//   of context on each side and is replaceable.
// 600 seeded random documents; a failure prints its seed.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';

const pageId = '1001';
const viewer = 'viewer-1';
const editor = 'editor-1';
const nbsp = ' ';
const fixedTypes = new Set([
  'codeBlock',
  'extension',
  'bodiedExtension',
  'multiBodiedExtension',
  'extensionFrame',
  'syncBlock',
  'bodiedSyncBlock',
]);

function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  return { next, int, pick: (list) => list[int(list.length)], chance: (p) => next() < p };
}

// ---- Generator -------------------------------------------------------------------------------
const markPool = [
  { type: 'strong' },
  { type: 'em' },
  { type: 'link', attrs: { href: 'https://example.test/a' } },
  { type: 'link', attrs: { href: 'https://example.test/b' } },
  { type: 'annotation', attrs: { id: 'c1', annotationType: 'inlineComment' } },
  { type: 'annotation', attrs: { id: 'c2', annotationType: 'inlineComment' } },
];
function textNode(r) {
  const letters = ['a', 'b', 'c', ' ', nbsp, 'a', 'b'];
  let text = '';
  for (let i = 1 + r.int(5); i > 0; i--) text += r.pick(letters);
  const marks = markPool.filter((m) => r.chance(m.type === 'link' ? 0.08 : 0.2));
  const links = marks.filter((m) => m.type === 'link');
  const kept = marks.filter((m) => m.type !== 'link' || m === links[0]);
  // Confluence may reorder a node's marks: the order carries no meaning.
  if (r.chance(0.5)) kept.reverse();
  return { type: 'text', text, ...(kept.length ? { marks: structuredClone(kept) } : {}) };
}
function inline(r) {
  if (r.chance(0.85)) return textNode(r);
  return r.chance(0.5)
    ? { type: 'mention', attrs: { id: 'u1', text: '@ab' } }
    : { type: 'status', attrs: { text: 'ba', color: 'green' } };
}
function textBlock(r, type = r.chance(0.8) ? 'paragraph' : 'heading') {
  const content = [];
  for (let i = 1 + r.int(5); i > 0; i--) content.push(inline(r));
  return { type, ...(type === 'heading' ? { attrs: { level: 2 } } : {}), content };
}
function block(r, depth = 0) {
  const kind = r.int(depth ? 6 : 10);
  if (kind === 6)
    return { type: 'panel', attrs: { panelType: 'info' }, content: [block(r, 1), textBlock(r)] };
  if (kind === 7)
    return {
      type: 'bulletList',
      content: [1, 2].map(() => ({ type: 'listItem', content: [textBlock(r, 'paragraph')] })),
    };
  if (kind === 8)
    return {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [1, 2].map(() => ({
            type: 'tableCell',
            attrs: {},
            content: [textBlock(r, 'paragraph')],
          })),
        },
      ],
    };
  if (kind === 9)
    return r.chance(0.5)
      ? {
          type: 'codeBlock',
          attrs: { language: 'text' },
          content: [{ type: 'text', text: r.pick(['ab', 'a b', 'ba ab']) }],
        }
      : {
          type: 'bodiedExtension',
          attrs: { extensionType: 'x', extensionKey: 'y' },
          content: [textBlock(r, 'paragraph')],
        };
  return textBlock(r);
}

// ---- The independent implementation ----------------------------------------------------------
const norm = (s) => s.split(nbsp).join(' ');
const marksOf = (node) => (node.marks ?? []).map((m) => JSON.stringify(m)).sort();
/** Every block in document order: where it is, whether it is fixed, and its items. */
function blocksOf(doc) {
  const out = [];
  const walk = (node, path, fixed) => {
    const here = fixed || fixedTypes.has(node.type);
    if (['paragraph', 'heading', 'codeBlock'].includes(node.type)) {
      const items = [];
      for (const kid of node.content ?? []) {
        if (kid.type === 'text') {
          const all = marksOf(kid);
          for (const c of kid.text)
            items.push({
              c,
              marks: JSON.stringify(all),
              format: JSON.stringify(all.filter((m) => JSON.parse(m).type !== 'annotation')),
              comments: all.filter((m) => JSON.parse(m).type === 'annotation'),
            });
        } else
          items.push({
            node: JSON.stringify(kid),
            reads:
              kid.type === 'mention'
                ? kid.attrs.text.replace(/^@/, '')
                : kid.attrs.text.toUpperCase(),
          });
      }
      out.push({ path, fixed: here, items });
      return;
    }
    (node.content ?? []).forEach((kid, i) => walk(kid, [...path, i], here));
  };
  walk(doc, [], false);
  return out;
}
const readAs = (items) => items.map((i) => (i.c === undefined ? i.reads : norm(i.c))).join('');
/** Occurrences of `needle`, each with its 40 characters of context and whether it is replaceable. */
function find(doc, needle) {
  const wanted = [...norm(needle)];
  const found = [];
  blocksOf(doc).forEach((b, blockIndex) => {
    let i = 0;
    while (i + wanted.length <= b.items.length) {
      const slice = b.items.slice(i, i + wanted.length);
      if (slice.every((item, k) => item.c !== undefined && norm(item.c) === wanted[k])) {
        const reasons = [];
        if (b.fixed) reasons.push('The text is inside code, a macro or a synced block.');
        if (slice.some((x) => x.format !== slice[0].format))
          reasons.push('The text has mixed formatting or links.');
        const comments = new Set(slice.flatMap((x) => x.comments));
        if ([...comments].some((c) => slice.some((x) => !x.comments.includes(c))))
          reasons.push('An inline comment covers only part of the text.');
        const lead = readAs(b.items.slice(0, i));
        const tail = readAs(b.items.slice(i + wanted.length));
        found.push({
          blockIndex,
          start: i,
          length: wanted.length,
          reasons,
          before: lead.slice(-40).slice(lead.length ? -40 : 0),
          after: tail.slice(0, 40),
        });
        i += wanted.length;
      } else i++;
    }
  });
  // A block's position as the page counts it: blocks holding text, in document order.
  const holding = blocksOf(doc).map((b) => b.items.some((x) => x.c !== undefined));
  for (const f of found) f.position = holding.slice(0, f.blockIndex).filter(Boolean).length;
  return found;
}
/**
 * The places the text appears that the app can't change: in the blocks' text read one after the
 * other, without overlap, each match that isn't one of `found` and doesn't lie within one block's
 * unbroken characters (it crosses an inline node or a block boundary).
 */
function elsewhere(doc, needle, found) {
  // Only blocks holding text count, as the page counts them (`position`).
  const blocks = blocksOf(doc).filter((b) => b.items.some((x) => x.c !== undefined));
  const texts = blocks.map((b) => readAs(b.items));
  const starts = [];
  let joined = '';
  for (const text of texts) {
    starts.push(joined.length);
    joined += text;
  }
  const known = new Set(
    found.map(
      (f) => starts[f.position] + readAs(blocks[f.position].items.slice(0, f.start)).length,
    ),
  );
  const blockAt = (position) => starts.findLastIndex((s) => s <= position);
  const plain = (index, from, to) => {
    // Whether characters from..to of the block are all text, with no inline node among them.
    let at = 0;
    for (const item of blocks[index].items) {
      const width = item.c === undefined ? item.reads.length : 1;
      if (item.c === undefined && at < to && at + width > from) return false;
      at += width;
    }
    return true;
  };
  const wanted = norm(needle);
  const places = [];
  for (
    let at = joined.indexOf(wanted);
    at >= 0 && wanted;
    at = joined.indexOf(wanted, at + wanted.length)
  ) {
    if (known.has(at)) continue;
    const first = blockAt(at);
    const last = blockAt(at + wanted.length - 1);
    if (first === last && plain(first, at - starts[first], at - starts[first] + wanted.length))
      continue;
    places.push({ first, last });
  }
  return places;
}
/** What a reader and Confluence see of a document: its skeleton and each block's characters. */
function view(doc, paths) {
  const copy = structuredClone(doc);
  const blocks = paths.map((path) => {
    const node = path.reduce((n, i) => n.content[i], copy);
    const [b] = blocksOf({ type: 'doc', content: [{ ...node, type: node.type }] });
    node.content = [];
    return (b?.items ?? []).map((i) => (i.c === undefined ? i.node : `${i.c}${i.marks}`));
  });
  return { skeleton: JSON.stringify(copy), blocks };
}
function expectedAfter(doc, at, replacement) {
  const paths = blocksOf(doc).map((b) => b.path);
  const v = view(doc, paths);
  const marks = blocksOf(doc)[at.blockIndex].items[at.start].marks;
  v.blocks[at.blockIndex].splice(
    at.start,
    at.length,
    ...[...replacement].map((c) => `${c}${marks}`),
  );
  return { paths, ...v };
}

// ---- The property ----------------------------------------------------------------------------
async function one(seed) {
  const r = random(seed);
  const content = [];
  for (let i = 2 + r.int(4); i > 0; i--) content.push(block(r));
  const doc = { type: 'doc', version: 1, content };
  const blocks = blocksOf(doc);
  // A selection: usually characters of one block as a reader sees them (so it may cross an
  // inline node or a formatting boundary), sometimes text the page doesn't hold.
  const source = readAs(r.pick(blocks).items);
  const from = r.int(Math.max(1, source.length));
  let needle = r.chance(0.05) ? 'abcabc' : source.slice(from, from + 1 + r.int(4));
  if (!needle.trim()) needle = 'a';
  const replacement = r.pick(['', 'X', 'new text', `${needle}!`, ' y ', 'é😀']);
  const a = app();
  a.site.page(pageId, JSON.stringify(doc), { viewers: [viewer], editors: [editor] });
  const original = a.site.body(pageId);
  const found = find(doc, needle);
  const other = found.length ? elsewhere(doc, needle, found) : [];
  const total = found.length + other.length;

  const where = await a.ok(viewer, 'locate', { pageId, selected: needle });
  assert.equal(where.count, total, 'occurrence count');
  const choosable = found.length >= 1 && total <= 20;
  if (choosable) {
    const shown = where.choices.slice(0, found.length);
    assert.deepEqual(
      shown.map((c) => [c.before, c.after]),
      found.map((f) => [f.before, f.after]),
      'context',
    );
    assert.deepEqual(
      shown.map((c) => c.manual === ''),
      found.map((f) => f.reasons.length === 0),
      'which choices are manual',
    );
    shown.forEach(
      (c, i) => c.manual && assert.ok(found[i].reasons.includes(c.manual), `reason "${c.manual}"`),
    );
    // The places the app can't change follow, each with its reason.
    assert.equal(where.choices.length, total);
    assert.ok(
      where.choices.slice(found.length).every((c) => c.manual !== ''),
      'a place across an inline node or blocks is manual',
    );
  } else assert.notEqual(where.manual, '', 'no choice to offer');
  const occurrence = choosable ? r.int(found.length) : 0;
  const target = found[occurrence];
  const submitted = await a.ok(viewer, 'submit', {
    pageId,
    selected: needle,
    payload: { count: where.count, occurrence, replacement },
  });
  // Deleting all the text an inline comment is on would detach it.
  const commented = (c) =>
    blocksOf(doc)
      .flatMap((b) => b.items)
      .filter((x) => x.comments?.includes(c)).length;
  const detaches =
    choosable &&
    replacement === '' &&
    blocksOf(doc)
      [target.blockIndex].items.slice(target.start, target.start + target.length)
      .flatMap((x) => x.comments)
      .some((c, _, all) => commented(c) === all.filter((y) => y === c).length);
  const replaceable = choosable && target.reasons.length === 0 && !detaches;
  assert.equal(submitted.manual === '', replaceable, `manual: "${submitted.manual}"`);

  // Sometimes the page is edited before the review.
  let current = doc;
  const edit = r.int(5);
  if (edit) {
    current = structuredClone(doc);
    const top = r.int(current.content.length);
    if (edit === 1)
      current.content.splice(top, 0, {
        type: 'paragraph',
        content: [{ type: 'text', text: 'zzz' }],
      });
    if (edit === 2) current.content.splice(top, 0, structuredClone(current.content[top]));
    if (edit === 3) current.content.splice(top, 1);
    if (edit === 4) {
      const paragraph = blocksOf(current)
        .filter((b) => !b.fixed)
        .map((b) => b.path.reduce((n, i) => n.content[i], current));
      r.pick(paragraph).content.unshift({ type: 'text', text: r.pick(['q', 'a', ' ']) });
    }
    if (!current.content.length)
      current.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'left' }] });
    a.site.edit(pageId, JSON.stringify(current));
  }
  const now = find(current, needle);
  let landing;
  if (replaceable && !edit) landing = target;
  // After an edit: only text whose context was unique at submission, still unique, replaceable,
  // and in the block at the same position.
  if (replaceable && edit) {
    const twins = found.filter((f) => f.before === target.before && f.after === target.after);
    const same = now.filter((f) => f.before === target.before && f.after === target.after);
    if (
      twins.length === 1 &&
      same.length === 1 &&
      same[0].reasons.length === 0 &&
      same[0].position === target.position
    )
      [landing] = same;
  }
  const [listed] = (await a.ok(editor, 'list', { pageId })).suggestions;
  const expectedState = !replaceable
    ? 'manual'
    : !landing
      ? 'outdated'
      : edit
        ? 'changed'
        : 'ready';
  assert.equal(listed.state, expectedState, 'state at list time');

  const body = a.site.body(pageId);
  const preview = await a.call(editor, 'preview', {
    pageId,
    payload: { suggestionId: submitted.id },
  });
  if (!landing) {
    assert.equal(preview.ok, false, 'a preview of something the app must not write');
    assert.equal(a.site.calls.filter((c) => c.method === 'PUT').length, 0);
    assert.equal(a.site.body(pageId), body);
    return expectedState;
  }
  assert.equal(preview.ok, true, `preview refused: ${preview.error}`);
  // The popup shows the listed context; the preview locates exactly that context, so it is what
  // lands.
  assert.deepEqual(
    [listed.before, listed.after, preview.value.changed],
    [landing.before, landing.after, Boolean(edit)],
  );
  const outcome = await a.ok(editor, 'accept', {
    pageId,
    payload: { previewId: preview.value.previewId },
  });
  assert.equal(outcome.outcome, 'accepted');
  const want = expectedAfter(current, landing, replacement);
  const got = view(JSON.parse(a.site.body(pageId)), want.paths);
  assert.equal(
    got.skeleton,
    want.skeleton,
    'everything outside the text blocks is byte for byte the same',
  );
  assert.deepEqual(
    got.blocks,
    want.blocks,
    'only the selected characters changed, and the new ones carry their marks',
  );
  assert.equal(a.site.calls.filter((c) => c.method === 'PUT').length, 1);
  assert.notEqual(original, undefined);
  return expectedState;
}

test('600 random documents: count, context, manual reasons, state after edits, and the exact result of each accept', async () => {
  const seen = {};
  for (let seed = 1; seed <= 600; seed++) {
    try {
      const state = await one(seed);
      seen[state] = (seen[state] ?? 0) + 1;
    } catch (error) {
      error.message = `seed ${seed}: ${error.message}`;
      throw error;
    }
  }
  // The generator reaches every state often enough to mean something.
  for (const state of ['ready', 'changed', 'outdated', 'manual'])
    assert.ok(seen[state] >= 20, `${state}: ${seen[state]}`);
});
