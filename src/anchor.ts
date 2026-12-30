// Where a selection sits in a page's ADF body, and the body with it replaced (spec, Behavior and
// limits). Pure functions: no Confluence or storage access.
//
// Measured (spec, Verified APIs): Confluence's `selectedText` is the rendered text of the
// selection with every mark flattened, trimmed, and with consecutive blocks joined without any
// separator; a mention shows as the person's name, a status as its upper-case label, an emoji as
// nothing. So the app finds a selection only where it lies in one run of plain text, and every
// other selection becomes a manual suggestion.
import { createHash } from 'node:crypto';
import { isRecord } from './shared/response.mjs';

interface Mark {
  type: string;
  attrs?: Record<string, unknown>;
}
export interface Node {
  type: string;
  text?: string;
  marks?: Mark[];
  attrs?: Record<string, unknown>;
  content?: Node[];
}

/** Where the app never changes text: code, macros and synced blocks. */
const fixed = new Set([
  'codeBlock',
  'extension',
  'bodiedExtension',
  'multiBodiedExtension',
  'extensionFrame',
  'syncBlock',
  'bodiedSyncBlock',
]);
// More than this many occurrences can't be offered as a choice.
export const maxChoices = 20;
// Context kept on each side of a selection, from its own block.
const contextLength = 40;

/** One run: adjacent text nodes of one block, whatever their marks. */
interface Run {
  /** Child indexes from the document down to the block. */
  path: number[];
  /** Indexes of the run's text nodes in the block's content. */
  nodes: number[];
  /** The run's text, a non-breaking space read as a space. */
  text: string;
  /** Where the run starts in its block's text. */
  offset: number;
  block: number;
  fixed: boolean;
}

interface Block {
  /** The block's text as a reader sees it, inline nodes included. */
  text: string;
}

/** A selection's place: run index and its start and end in the run's text. */
export interface Occurrence {
  run: number;
  start: number;
  end: number;
}

const normalize = (text: string) => text.replace(/\u00a0/g, ' ');

/** What an inline node other than text shows in the page, for context only. */
function inlineText(node: Node) {
  const attrs = node.attrs ?? {};
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  switch (node.type) {
    case 'mention':
      return text(attrs.text).replace(/^@/, '');
    case 'emoji':
      return text(attrs.text) || text(attrs.shortName);
    case 'status':
      return text(attrs.text).toUpperCase();
    case 'date': {
      const ms = Number(attrs.timestamp);
      return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '';
    }
    case 'inlineCard':
      return text(attrs.url);
    case 'hardBreak':
      return ' ';
    default:
      return '';
  }
}

/** A valid ADF document, or undefined. */
export function parseDoc(value: unknown): Node | undefined {
  if (typeof value !== 'string') return undefined;
  let doc: unknown;
  try {
    doc = JSON.parse(value);
  } catch {
    return undefined;
  }
  return isRecord(doc) && doc.type === 'doc' && Array.isArray(doc.content)
    ? (doc as unknown as Node)
    : undefined;
}

/** Every block (a node holding text) and run of a document, in document order. */
export function index(doc: Node) {
  const blocks: Block[] = [];
  const runs: Run[] = [];
  const walk = (node: Node, path: number[], inFixed: boolean) => {
    const here = inFixed || fixed.has(node.type);
    const kids = Array.isArray(node.content) ? node.content : [];
    if (kids.some((k) => isRecord(k) && k.type === 'text')) {
      const block = blocks.length;
      let text = '';
      let current: Run | undefined;
      kids.forEach((kid, i) => {
        if (isRecord(kid) && kid.type === 'text' && typeof kid.text === 'string') {
          if (!current) {
            current = { path, nodes: [], text: '', offset: text.length, block, fixed: here };
            runs.push(current);
          }
          current.nodes.push(i);
          current.text += normalize(kid.text);
          text += normalize(kid.text);
        } else {
          current = undefined;
          text += isRecord(kid) ? inlineText(kid) : '';
        }
      });
      blocks.push({ text });
      return;
    }
    kids.forEach((kid, i) => {
      if (isRecord(kid)) walk(kid, [...path, i], here);
    });
  };
  walk(doc, [], false);
  return { blocks, runs };
}

type Indexed = ReturnType<typeof index>;

/** Every occurrence of `selected`, without overlap, in document order. */
export function occurrences({ runs }: Indexed, selected: string): Occurrence[] {
  const needle = normalize(selected);
  const found: Occurrence[] = [];
  if (!needle) return found;
  runs.forEach((run, r) => {
    for (
      let at = run.text.indexOf(needle);
      at >= 0;
      at = run.text.indexOf(needle, at + needle.length)
    )
      found.push({ run: r, start: at, end: at + needle.length });
  });
  return found;
}

/** The position of an occurrence's block among the document's blocks. */
export const blockOf = (indexed: Indexed, at: Occurrence) => indexed.runs[at.run]?.block ?? -1;

/** The text around an occurrence in its block: up to 40 characters each side. */
export function context(indexed: Indexed, at: Occurrence) {
  const run = indexed.runs[at.run];
  const block = run ? indexed.blocks[run.block] : undefined;
  if (!run || !block) return { before: '', after: '' };
  const start = run.offset + at.start;
  const end = run.offset + at.end;
  return {
    before: block.text.slice(Math.max(0, start - contextLength), start),
    after: block.text.slice(end, end + contextLength),
  };
}

const nodeAt = (doc: Node, path: number[]) =>
  path.reduce<Node | undefined>((node, i) => node?.content?.[i], doc);
const isAnnotation = (mark: Mark) => mark.type === 'annotation';
const key = (marks: Mark[]) =>
  JSON.stringify(marks.map((m) => JSON.stringify(m)).sort((a, b) => (a < b ? -1 : 1)));

/** The text nodes an occurrence touches: block index, and each node's index and overlap. */
function touched(doc: Node, run: Run, at: Occurrence) {
  const block = nodeAt(doc, run.path);
  const parts: { index: number; node: Node; from: number; to: number }[] = [];
  let offset = 0;
  for (const i of run.nodes) {
    const node = block?.content?.[i];
    const length = node?.text?.length ?? 0;
    if (node && offset < at.end && offset + length > at.start)
      parts.push({
        index: i,
        node,
        from: Math.max(0, at.start - offset),
        to: Math.min(length, at.end - offset),
      });
    offset += length;
  }
  return { block, parts };
}

/** Why an occurrence can't be replaced, or null when it can. */
export function unreplaceable(doc: Node, indexed: Indexed, at: Occurrence): string | null {
  const run = indexed.runs[at.run];
  if (!run) return "The text couldn't be found in the page.";
  if (run.fixed) return 'The text is inside code, a macro or a synced block.';
  const { parts } = touched(doc, run, at);
  if (!parts.length) return "The text couldn't be found in the page.";
  const plain = parts.map((p) => key((p.node.marks ?? []).filter((m) => !isAnnotation(m))));
  if (plain.some((k) => k !== plain[0])) return 'The text has mixed formatting or links.';
  const annotations = parts.map(
    (p) => new Set((p.node.marks ?? []).filter(isAnnotation).map((m) => JSON.stringify(m))),
  );
  const all = new Set(annotations.flatMap((s) => [...s]));
  if ([...all].some((a) => annotations.some((s) => !s.has(a))))
    return 'An inline comment covers only part of the text.';
  return null;
}

/**
 * The document with one occurrence replaced: one text node with the selection's marks (its
 * whole-selection inline comments included), the rest of the touched nodes kept around it.
 * Call only for a replaceable occurrence.
 */
export function replace(doc: Node, indexed: Indexed, at: Occurrence, replacement: string): Node {
  const copy = structuredClone(doc);
  const run = indexed.runs[at.run];
  if (!run) throw Error('Unknown run');
  const { block, parts } = touched(copy, run, at);
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (!block?.content || !first || !last) throw Error('Unknown occurrence');
  const piece = (node: Node, text: string): Node[] =>
    text ? [{ ...structuredClone(node), text }] : [];
  // The replacement carries the marks every touched node shares (unreplaceable() checked them).
  const shared = (first.node.marks ?? []).filter((m) =>
    parts.every((p) => (p.node.marks ?? []).some((o) => JSON.stringify(o) === JSON.stringify(m))),
  );
  const middle: Node[] = replacement
    ? [{ type: 'text', text: replacement, ...(shared.length ? { marks: shared } : {}) }]
    : [];
  block.content.splice(
    first.index,
    last.index - first.index + 1,
    ...piece(first.node, (first.node.text ?? '').slice(0, first.from)),
    ...middle,
    ...piece(last.node, (last.node.text ?? '').slice(last.to)),
  );
  return copy;
}

/** A block's text as a reader sees it. */
function blockText(block: Node | undefined) {
  return (block?.content ?? [])
    .map((kid) =>
      isRecord(kid) && kid.type === 'text' && typeof kid.text === 'string'
        ? normalize(kid.text)
        : isRecord(kid)
          ? inlineText(kid)
          : '',
    )
    .join('');
}

/**
 * Whether `after` differs from `before` only in the replaced block, and that block reads as the
 * old text with exactly this substitution. Anything else means nothing is written.
 */
export function onlyChanged(
  before: Node,
  after: Node,
  indexed: Indexed,
  at: Occurrence,
  replacement: string,
) {
  const run = indexed.runs[at.run];
  if (!run) return false;
  const strip = (doc: Node) => {
    const copy = structuredClone(doc);
    const block = nodeAt(copy, run.path);
    if (!block) return undefined;
    block.content = [];
    return JSON.stringify(copy);
  };
  const outside = strip(before);
  if (outside === undefined || outside !== strip(after)) return false;
  const old = blockText(nodeAt(before, run.path));
  const start = run.offset + at.start;
  const expected = old.slice(0, start) + normalize(replacement) + old.slice(run.offset + at.end);
  return blockText(nodeAt(after, run.path)) === expected;
}

/**
 * A copy of an ADF value without what Confluence adds or drops when it saves a body (spec, Proof
 * of concept step 2; measured on drafts too): a table's `__autoSize`, a macro's `_parentId`
 * parameter, a `layout` of "default" (the same as none), the `localId` the editor gives inline
 * nodes such as mentions, and attributes those leave empty; keys
 * and a node's marks in a fixed order; adjacent text nodes with the same marks joined.
 */
function canonical(value: unknown, name = ''): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => canonical(v));
    if (name === 'marks') return items.map((m) => JSON.stringify(m)).sort();
    const out: unknown[] = [];
    for (const item of items) {
      const last = out[out.length - 1];
      if (
        isRecord(item) &&
        isRecord(last) &&
        item.type === 'text' &&
        last.type === 'text' &&
        typeof item.text === 'string' &&
        typeof last.text === 'string' &&
        JSON.stringify(item.marks ?? []) === JSON.stringify(last.marks ?? [])
      )
        out[out.length - 1] = { ...last, text: last.text + item.text };
      else out.push(item);
    }
    return out;
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const field of Object.keys(value).sort()) {
    const v = value[field];
    if (
      field === '__autoSize' ||
      field === '_parentId' ||
      field === 'localId' ||
      (field === 'layout' && v === 'default')
    )
      continue;
    const c = canonical(v, field);
    if (field === 'attrs' && isRecord(c) && !Object.keys(c).length) continue;
    out[field] = c;
  }
  return out;
}

/**
 * Whether two ADF bodies hold the same page, apart from Confluence's save-time differences. A
 * body that isn't ADF is never the same.
 */
export function sameDocument(a: string, b: string) {
  if (a === b) return true;
  const x = parseDoc(a);
  const y = parseDoc(b);
  return Boolean(x && y) && JSON.stringify(canonical(x)) === JSON.stringify(canonical(y));
}

/** SHA-256 of a body as it is sent. */
export const hash = (body: string) => createHash('sha256').update(body).digest('hex');

const crossesInline = 'The text crosses a mention, date, status, emoji or line break.';
const crossesBlocks = 'The text spans more than one paragraph, list item or cell.';

/**
 * The places `selected` appears as a reader sees the page that aren't among `found` (the
 * occurrences in runs): across or inside a mention, status, date or line break, or across the
 * join of two blocks (Confluence joins blocks with nothing between them). Each with its context
 * and why the app can't change it. A place inside a single run (an overlapping variant of an
 * occurrence already found) isn't one.
 */
export function elsewhere({ blocks, runs }: Indexed, selected: string, found: Occurrence[]) {
  const needle = normalize(selected);
  const starts: number[] = [];
  let joined = '';
  for (const b of blocks) {
    starts.push(joined.length);
    joined += b.text;
  }
  const blockAt = (position: number) => {
    let i = 0;
    while (i + 1 < starts.length && (starts[i + 1] ?? Infinity) <= position) i++;
    return i;
  };
  const known = new Set(
    found.map((o) => {
      const run = runs[o.run];
      return run ? (starts[run.block] ?? 0) + run.offset + o.start : -1;
    }),
  );
  const inRun = (block: number, from: number, to: number) =>
    runs.some((r) => r.block === block && r.offset <= from && to <= r.offset + r.text.length);
  const places: { before: string; after: string; manual: string }[] = [];
  if (!needle) return places;
  for (let at = joined.indexOf(needle); at >= 0; at = joined.indexOf(needle, at + needle.length)) {
    if (known.has(at)) continue;
    const first = blockAt(at);
    const last = blockAt(at + needle.length - 1);
    const firstStart = starts[first] ?? 0;
    const lastStart = starts[last] ?? 0;
    const from = at - firstStart;
    if (first === last && inRun(first, from, from + needle.length)) continue;
    const end = at + needle.length - lastStart;
    places.push({
      before: (blocks[first]?.text ?? '').slice(Math.max(0, from - contextLength), from),
      after: (blocks[last]?.text ?? '').slice(end, end + contextLength),
      manual: first === last ? crossesInline : crossesBlocks,
    });
  }
  return places;
}

/** Whether `after` lost an inline comment `before` had: its text was deleted entirely. */
export function detachesComment(before: Node, after: Node) {
  const comments = (doc: Node) => {
    const ids = new Set<string>();
    const walk = (node: Node) => {
      for (const m of node.marks ?? [])
        if (isAnnotation(m) && typeof m.attrs?.id === 'string') ids.add(m.attrs.id);
      for (const kid of node.content ?? []) if (isRecord(kid)) walk(kid);
    };
    walk(doc);
    return ids;
  };
  const kept = comments(after);
  return [...comments(before)].some((id) => !kept.has(id));
}

/** Why a selection that isn't in one run can't be found, for the manual reason. */
export function notFoundReason({ blocks }: Indexed, selected: string) {
  const needle = normalize(selected);
  if (blocks.some((b) => b.text.includes(needle))) return crossesInline;
  const joined = blocks.map((b) => b.text).join('');
  if (joined.includes(needle)) return crossesBlocks;
  return "The text couldn't be found in the page.";
}
