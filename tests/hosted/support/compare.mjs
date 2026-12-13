// Independent checks of what an accept wrote, on Confluence's own reads. Confluence normalizes a
// body when it saves (spec, Proof of concept step 2): it may reorder a node's marks, add a table
// layout, drop a table's `__autoSize`, add `_parentId` to macro parameters and merge adjacent text
// nodes. Those are ignored;
// any other difference counts.

const inline = (node) =>
  node.type === 'text'
    ? node.text.replace(/\u00a0/g, ' ')
    : node.type === 'mention'
      ? String(node.attrs?.text ?? '').replace(/^@/, '')
      : node.type === 'status'
        ? String(node.attrs?.text ?? '').toUpperCase()
        : node.type === 'emoji'
          ? String(node.attrs?.text ?? '')
          : node.type === 'hardBreak'
            ? ' '
            : '';

/** A copy with Confluence's save-time differences removed. */
function normalize(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value.map(normalize)) {
      const last = out[out.length - 1];
      if (
        item?.type === 'text' &&
        last?.type === 'text' &&
        JSON.stringify(last.marks ?? []) === JSON.stringify(item.marks ?? [])
      )
        last.text += item.text;
      else out.push(item);
    }
    return out;
  }
  if (!value || typeof value !== 'object') return value;
  const copy = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === '_parentId' || key === 'layout' || key === '__autoSize') continue;
    copy[key] =
      key === 'marks' ? normalize(v).map(JSON.stringify).sort().map(JSON.parse) : normalize(v);
    // Attributes left empty by the removals above are the same as none.
    if (key === 'attrs' && !Object.keys(copy[key] ?? {}).length) delete copy[key];
  }
  return copy;
}

/** Every block holding inline content: path, node and the text a reader sees. */
function blocks(doc) {
  const out = [];
  const walk = (node, path) => {
    const kids = node.content ?? [];
    if (kids.some((k) => k.type === 'text')) {
      out.push({ path: path.join('.'), node, text: kids.map(inline).join('') });
      return;
    }
    kids.forEach((k, i) => walk(k, [...path, i]));
  };
  walk(doc, []);
  return out;
}

/**
 * The differences between two versions other than `selected` → `replacement` at its `nth`
 * occurrence in the one block whose text holds `block`. Empty when the write did exactly that.
 */
export function unintended(before, after, { block, selected, replacement, nth = 0 }) {
  const problems = [];
  const old = blocks(normalize(before));
  const now = blocks(normalize(after));
  if (JSON.stringify(old.map((b) => b.path)) !== JSON.stringify(now.map((b) => b.path)))
    return ['the block structure changed'];
  const targets = old.filter((b) => b.text.includes(block));
  if (targets.length !== 1) return [`${targets.length} blocks hold "${block}"`];
  for (const [i, b] of old.entries()) {
    if (b.path === targets[0].path) {
      let at = -1;
      for (let k = 0; k <= nth; k++)
        at = b.text.indexOf(selected, at < 0 ? 0 : at + selected.length);
      const expected = b.text.slice(0, at) + replacement + b.text.slice(at + selected.length);
      if (at < 0 || now[i].text !== expected)
        problems.push(`target block reads "${now[i].text}", expected "${expected}"`);
    } else if (JSON.stringify(now[i].node) !== JSON.stringify(b.node))
      problems.push(`collateral change at ${b.path}: "${now[i].text}"`);
  }
  const strip = (doc) => {
    const copy = normalize(doc);
    for (const b of blocks(copy)) b.node.content = [];
    return copy;
  };
  const outside = difference(strip(before), strip(after));
  if (outside) problems.push(`a change outside the text blocks at ${outside}`);
  return problems;
}

/** The first place two JSON values differ, with both sides, or '' when they are equal. */
function difference(a, b, path = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return '';
  if (a && b && typeof a === 'object' && typeof b === 'object')
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = difference(a[key], b[key], `${path}/${key}`);
      if (found) return found;
    }
  const show = (v) => JSON.stringify(v)?.slice(0, 120);
  return `${path || '/'}: ${show(a)} became ${show(b)}`;
}

/** The inline comment marks in a body, by comment ID, with the text each covers. */
export function comments(doc) {
  const found = {};
  const walk = (node) => {
    for (const m of node.marks ?? [])
      if (m.type === 'annotation')
        found[m.attrs.id] = (found[m.attrs.id] ?? '') + (node.text ?? '');
    (node.content ?? []).forEach(walk);
  };
  walk(doc);
  return found;
}
