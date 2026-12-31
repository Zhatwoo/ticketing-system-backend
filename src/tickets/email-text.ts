const HIDDEN = new Set(['style', 'script', 'title']);
const BLOCKS =
  /^\/?(p|div|br|tr|table|ul|ol|li|h[1-6]|blockquote|section|article|hr|pre)$/;
const ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** The readable text of an email that has no plain-text part. One pass, so a hostile email cannot make it slow. */
export function htmlToText(html: string) {
  let hidden = '';
  let out = '';
  // Every second piece is the inside of a tag.
  html.split(/<([^<>]*)>/).forEach((piece, i) => {
    if (i % 2 === 0) {
      if (!hidden) out += piece.replace(/\s+/g, ' ');
      return;
    }
    if (piece.startsWith('!--') || hidden === '!--') {
      hidden = piece.endsWith('--') ? '' : '!--';
      return;
    }
    const name = /^\/?[a-z0-9]*/i.exec(piece)![0].toLowerCase();
    if (hidden) {
      if (name === `/${hidden}`) hidden = '';
    } else if (HIDDEN.has(name)) hidden = name;
    else if (BLOCKS.test(name)) out += '\n';
  });
  return out
    .replace(
      /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi,
      (whole, decimal?: string, hex?: string, name?: string) => {
        if (name) return ENTITIES[name.toLowerCase()] ?? whole;
        const code = decimal ? Number(decimal) : parseInt(hex!, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      },
    )
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * A reply without the copy of our own email below it, found by our address above the copy. Anything else that is
 * quoted stays: it may be what the person wants to show.
 */
export function withoutQuote(text: string, ours: string) {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => l.toLowerCase().includes(ours));
  if (at < 0 || lines[at].startsWith('>')) return text.trim();
  let start = at;
  let end = at + 1;

  if (/^[*\s]*From:/i.test(lines[at])) {
    // Outlook: a line of dashes, then the headers, then all of our email.
    if (/^\s*(_{5,}|-{2,}.*-{2,})\s*$/.test(lines[at - 1] ?? '')) start--;
    end = lines.length;
  } else {
    // Gmail, Apple Mail and others: "On <date>, <name> <address> wrote:", which may be split over lines.
    while (end < lines.length && /^\s*$|^\s*wrote:\s*$/.test(lines[end])) end++;
    if (!lines[end]?.startsWith('>')) return text.trim();
    while (
      end < lines.length &&
      (lines[end].startsWith('>') || !lines[end].trim())
    )
      end++;
    const on = [at, at - 1, at - 2].find((i) => lines[i]?.startsWith('On '));
    start = on ?? at;
  }
  const rest = [...lines.slice(0, start), ...lines.slice(end)]
    .join('\n')
    .trim();
  return rest || text.trim();
}
