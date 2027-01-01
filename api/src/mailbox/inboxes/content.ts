import { boundedHtmlFragment } from '../../sending/bounded-html.js';
import { htmlToPlain } from '../store.js';
import type { DefaultTreeAdapterMap } from 'parse5';

// Normalise the text shown to an agent, not the canonical MIME or stored headers. Characters no reader sees are
// stripped. A joiner survives inside a word or emoji sequence, and a variation selector after the emoji it belongs to;
// a bidi mark does not, since it can reorder how the text after it displays.
const STRIPPED = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFFA0\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u;
const INVISIBLE = new RegExp(STRIPPED.source, 'gu');
// What may sit before and after a joiner for it to belong to a word or emoji, and before a variation selector.
const BEFORE_JOINER = /[\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]/u;
const AFTER_JOINER = /[\p{L}\p{M}\p{Extended_Pictographic}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const KEYCAP_BASE = /^[0-9#*]$/;
const ASCII_LETTER = /^[A-Za-z]$/;
/** The code point before index i as text ('' at the start), a surrogate pair read as a whole. */
function codePointBefore(s: string, i: number) {
  if (i <= 0) return '';
  const low = s.charCodeAt(i - 1), high = i > 1 && low >= 0xdc00 && low <= 0xdfff ? s.charCodeAt(i - 2) : 0;
  return high >= 0xd800 && high <= 0xdbff ? s.slice(i - 2, i) : s[i - 1]!;
}
/** The code point starting at index i as text ('' at the end). */
function codePointAfter(s: string, i: number) {
  const cp = i < s.length ? s.codePointAt(i) : undefined;
  return cp === undefined ? '' : String.fromCodePoint(cp);
}
export const displayText = (s: string) => s.replace(INVISIBLE, (ch, i, whole: string) => {
  const cp = ch.codePointAt(0)!;
  // A joiner belongs to the word or emoji sequence it joins, unless it sits inside an ASCII word, where it hides one.
  if (cp === 0x200c || cp === 0x200d) {
    const before = codePointBefore(whole, i), after = codePointAfter(whole, i + ch.length);
    // A neighbour that is stripped itself does not count; the variation selector of an emoji still counts before a ZWJ.
    const countedBefore = !STRIPPED.test(before) || cp === 0x200d && before === '\uFE0F' && PICTOGRAPH.test(codePointBefore(whole, i - 1));
    return countedBefore && !STRIPPED.test(after) && BEFORE_JOINER.test(before) && AFTER_JOINER.test(after) && !(ASCII_LETTER.test(before) && ASCII_LETTER.test(after)) ? ch : '';
  }
  // A variation selector belongs to the emoji whose presentation it chooses, or to the base of a keycap.
  if (cp === 0xfe0e || cp === 0xfe0f) {
    const before = codePointBefore(whole, i);
    return PICTOGRAPH.test(before) || KEYCAP_BASE.test(before) && codePointAfter(whole, i + ch.length) === '\u20E3' ? ch : '';
  }
  return '';
});
function normalizedCss(value:string){
  return value.replace(/\/\*[\s\S]*?(?:\*\/|$)/g,'').replace(/\\([0-9a-f]{1,6})\s?|\\([^\r\n])/gi,(_,h,c)=>h?String.fromCodePoint(Math.min(0x10ffff,parseInt(h,16))):c).toLowerCase();
}
const HIDING_DECL = /^(?:display\s*:\s*none\b|visibility\s*:\s*(?:hidden|collapse)\b|color\s*:\s*transparent\b|clip\s*:\s*(?!auto\b)\S|clip-path\s*:\s*(?!none\b)\S|(?:text-indent|left|right|top|bottom|margin(?:-left|-right|-top|-bottom)?)\s*:\s*-\d{3,}|(?:max-)?(?:width|height)\s*:\s*0(?:\.0+)?(?:[a-z%]+)?\s*(?:!|$))/;
const CSS_NUMBER = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d{1,3})?)\s*([a-z%]*)$/;
function parseCssNumber(raw: string): [number, string] | undefined {
  const compact = raw.length > 64 ? raw.replace(/^0+(?=\d)/, '').replace(/(\.\d{1,16})\d+/, '$1') : raw;
  if (compact.length > 64) return undefined;
  const m = CSS_NUMBER.exec(compact);
  return m ? [Number(m[1]), m[2]!] : undefined;
}
const cssColor = (value: string | undefined) => value?.trim().toLowerCase().replace(/\s+/g, '').replace(/^(?:white|#fff|#ffffffff|rgb\(255,255,255\)|rgba\(255,255,255,1(?:\.0+)?\))$/, '#ffffff') || undefined;
function cssValue(css: string, property: string) {
  if (!css) return undefined;
  for (const decl of css.split(/[;{}]/)) {
    const colon = decl.indexOf(':');
    if (colon === -1 || decl.slice(0, colon).trim() !== property) continue;
    const rest = decl.slice(colon + 1), bang = rest.indexOf('!');
    const val = bang === -1 ? rest : rest.slice(0, bang);
    if (val) return val;
  }
  return undefined;
}
/** The background an element paints, or undefined when its parent's shows through. */
function backgroundOf(css: string, attr?: string) {
  const bg = cssColor(cssValue(css, 'background-color') ?? cssValue(css, 'background')) ?? cssColor(attr);
  return bg && !/^(?:transparent|none|inherit|initial|unset)$/.test(bg) ? bg : undefined;
}
const ABSOLUTE_FONT_SIZE = /^(?:xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|initial)$/;
function hidesCss(css: string) {
  if (!css) return false;
  for (const decl of css.split(/[;{}]/)) {
    const colon = decl.indexOf(':');
    if (colon === -1) continue;
    if (HIDING_DECL.test(decl.trim())) return true;
    if (decl.slice(0, colon).trim() === 'opacity') {
      const rest = decl.slice(colon + 1), bang = rest.indexOf('!');
      const parsed = parseCssNumber((bang === -1 ? rest : rest.slice(0, bang)).trim());
      if (parsed && parsed[0] < (parsed[1] === '%' ? 10 : 0.1)) return true;
    }
  }
  const fg = cssColor(cssValue(css, 'color'));
  return !!fg && fg === backgroundOf(css);
}
const RELATIVE_FONT_SIZE = /^(?:inherit|unset|revert|revert-layer|smaller|larger|math)$/;
/** Whether text at this element is zero/sub-2px sized, letting descendants with an explicit non-relative size show. */
function fontSizeState(css: string, inherited: boolean): boolean {
  if (!css) return inherited;
  let state = inherited, important = false;
  for (const decl of css.split(/[;{}]/)) {
    const colon = decl.indexOf(':');
    if (colon === -1 || decl.slice(0, colon).trim() !== 'font-size') continue;
    const rest = decl.slice(colon + 1), bang = rest.indexOf('!');
    const isImportant = bang !== -1 && rest.slice(bang + 1).trim() === 'important';
    if ((bang !== -1 && !isImportant) || (important && !isImportant)) continue;
    const val = (bang === -1 ? rest : rest.slice(0, bang)).trim();
    const next = fontSizeOf(val, inherited);
    if (next === undefined) continue;
    state = next; important = isImportant;
  }
  return state;
}
/** Whether a font-size value hides text, or undefined when a browser would ignore the value. */
function fontSizeOf(val: string, inherited: boolean): boolean | undefined {
  if (ABSOLUTE_FONT_SIZE.test(val)) return false;
  if (RELATIVE_FONT_SIZE.test(val) || /^(?:calc|clamp|min|max|var)\(/.test(val)) return inherited;
  const parsed = parseCssNumber(val);
  if (!parsed) return undefined;
  const [n, unit] = parsed;
  if (n < 0) return undefined;
  if (n === 0) return true;
  if (!unit) return undefined;
  if (unit === 'em' || unit === '%' || unit === 'ex' || unit === 'ch') return inherited;
  if (unit === 'px') return n < 2;
  if (unit === 'pt') return n < 1.5;
  if (unit === 'rem') return n < 0.125;
  return false;
}
/** Linear scan for a `bgcolor` or `background` attribute or style on a `<body>` or `<html>` start tag. */
function hasPageBackground(html: string): boolean {
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) return false;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end === -1) return false;
      i = end + 3;
      continue;
    }
    if (!/[a-z]/i.test(html[lt + 1] ?? '')) { i = lt + 1; continue; }
    // The tag ends at the first '>' outside a quoted attribute value.
    let j = lt + 1, quote = '', prev = '';
    for (; j < html.length; j++) {
      const ch = html[j]!;
      if (quote) { if (ch === quote) quote = ''; continue; }
      if (ch === '>') break;
      if ((ch === '"' || ch === "'") && prev === '=') quote = ch;
      if (ch > ' ') prev = ch;
    }
    const tag = html.slice(lt + 1, Math.min(j, lt + 6)).toLowerCase();
    if ((tag.startsWith('body') || tag.startsWith('html')) && (tag.length === 4 || !/[a-z0-9_-]/.test(tag[4]!))) {
      const attrs = html.slice(lt + 5, j).toLowerCase();
      if (attrs.includes('bgcolor') || attrs.includes('background')) return true;
    }
    i = j + 1;
  }
  return false;
}
/** Simple top-level class/id rules in `<style>` blocks that explicitly hide content or shrink it to zero. Never fetches CSS. */
function stylesheetHiding(root: { childNodes: DefaultTreeAdapterMap['childNode'][] }) {
  const hidden = new Set<string>(), tiny = new Set<string>(), sheets: string[] = [];
  const collect = (nodes: DefaultTreeAdapterMap['childNode'][]) => {
    for (const n of nodes) {
      if (!('tagName' in n)) continue;
      if (n.tagName === 'style') sheets.push(n.childNodes.map(c => 'value' in c ? c.value : '').join(''));
      else if (n.childNodes.length) collect(n.childNodes);
    }
  };
  collect(root.childNodes);
  for (const raw of sheets) {
    const css = normalizedCss(raw);
    let i = 0;
    while (i < css.length) {
      while (i < css.length && /\s/.test(css[i]!)) i++;
      if (i >= css.length) break;
      if (css[i] === '@') {
        while (i < css.length && css[i] !== '{' && css[i] !== ';') i++;
        if (css[i] === ';') { i++; continue; }
        if (css[i] === '{') {
          let depth = 1; i++;
          while (i < css.length && depth > 0) { if (css[i] === '{') depth++; else if (css[i] === '}') depth--; i++; }
        }
        continue;
      }
      const open = css.indexOf('{', i);
      if (open === -1) break;
      const prelude = css.slice(i, open);
      let depth = 1, j = open + 1;
      while (j < css.length && depth > 0) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; j++; }
      const body = css.slice(open + 1, depth === 0 ? j - 1 : j);
      i = j;
      const isHidden = hidesCss(body), isTiny = !isHidden && fontSizeState(body, false);
      if (!isHidden && !isTiny) continue;
      const target = isHidden ? hidden : tiny;
      for (const part of prelude.split(',')) {
        const m = /^([a-z][a-z0-9-]*|\*)?([.#])([a-z0-9_-]+)$/.exec(part.trim());
        if (m) target.add(`${m[1] && m[1] !== '*' ? m[1] : ''}${m[2]}${m[3]}`);
      }
    }
  }
  return { hidden, tiny };
}
function matchesSelector(set: Set<string>, tag: string, classes: string[], id: string | undefined) {
  if (!set.size) return false;
  if (id && (set.has('#' + id) || set.has(tag + '#' + id))) return true;
  return classes.some(cls => set.has('.' + cls) || set.has(tag + '.' + cls));
}
/** HTML is parsed locally and never rendered, visited, or treated as instructions. */
export function visibleMail(text: string | null, html: string | null, extract = '') {
  let hiddenContent = false;
  const strip=(s:string)=>{const out=displayText(s);if(out!==s)hiddenContent=true;return out;};
  const links: { text: string; href: string; mismatch: boolean }[] = [];
  const fragment = html ? boundedHtmlFragment(html) : null;
  const sheet = fragment ? stylesheetHiding(fragment) : { hidden: new Set<string>(), tiny: new Set<string>() };
  // Keep flagging stylesheets as visibility-dependent (no full CSS engine; never fetch CSS), while dropping only
  // elements matched by explicit hiding rules rather than every element with a class or id.
  const hasStylesheet=!!html && /<(?:style|link)\b/i.test(html);if(hasStylesheet)hiddenContent=true;
  // The page behind the text: white, unless a stylesheet or the <body> (which a fragment drops) may paint it.
  const page = hasStylesheet || (!!fragment && !!html && hasPageBackground(html)) ? undefined : '#ffffff';
  function walk(n: DefaultTreeAdapterMap['childNode'], tinyFont: boolean, behind: string | undefined): string {
    if (n.nodeName === '#text' && 'value' in n) {
      if (tinyFont) { if (n.value.trim()) hiddenContent = true; return ''; }
      return strip(n.value);
    }
    // An Outlook conditional comment ([if mso], or [if !mso]><!-- that reveals markup to everyone else, cut short or
    // not) shows Outlook other markup than this reads: flagged, never read as text.
    if (!('tagName' in n)) { if ('data' in n && /^\[if\b/i.test(n.data.trim())) hiddenContent = true; return ''; }
    const attr = (k: string) => n.attrs.find((a) => a.name === k)?.value;
    const inlineCss = attr('style') ? normalizedCss(attr('style')!) : '';
    const classes = (sheet.hidden.size || sheet.tiny.size) && attr('class') ? attr('class')!.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const id = (sheet.hidden.size || sheet.tiny.size) ? attr('id')?.trim().toLowerCase() : undefined;
    const background = attr('background') ? 'image' : backgroundOf(inlineCss, attr('bgcolor')) ?? behind;
    const fg = inlineCss ? cssColor(cssValue(inlineCss, 'color')) : undefined;
    if (
      // A frame shows another document (or its srcdoc), and a client that plays or embeds the element shows none of its fallback text.
      ['script', 'style', 'template', 'noscript', 'head', 'title', 'svg', 'math', 'iframe', 'noembed', 'noframes', 'object', 'applet', 'canvas', 'audio', 'video'].includes(n.tagName) || (n.tagName==='details' && attr('open')===undefined) ||
      attr('hidden') !== undefined ||
      attr('aria-hidden') === 'true' ||
      matchesSelector(sheet.hidden, n.tagName, classes, id) ||
      hidesCss(inlineCss) ||
      (!!fg && fg === background)
    ) {
      hiddenContent = true;
      return '';
    }
    const nextTiny = fontSizeState(inlineCss, tinyFont || matchesSelector(sheet.tiny, n.tagName, classes, id));
    const s = n.childNodes.map(c => walk(c, nextTiny, background)).join('');
    if (n.tagName === 'a' && !(nextTiny && !s.trim()) && links.length < 20 && extract.includes('links')) {
      try {
        const url = new URL(attr('href') ?? '');
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
          const claimed = s.trim().match(/^(?:https?:\/\/)?([\w-]+(?:\.[\w-]+)+)(?:[/:?#]|$)/i)?.[1];
          links.push({ text: s.trim(), href: url.href, mismatch: !!claimed && claimed.toLowerCase() !== url.hostname });
        }
      } catch {
        /* Not an absolute web link. */
      }
    }
    return ['div', 'p', 'br', 'li', 'tr'].includes(n.tagName) ? `\n${s}\n` : s;
  }
  const visible = fragment ? fragment.childNodes.map(c => walk(c, false, page)).join('') : strip(text ?? '');
  if (html && !fragment) hiddenContent = true;
  const PLAIN_URL = /\bhttps?:\/\/[^\s<>"'`]+/gi;
  if (extract.includes('links') && links.length < 20) {
    const seen = new Set(links.map(l => l.href));
    for (const match of visible.matchAll(PLAIN_URL)) {
      if (links.length >= 20) break;
      let raw = match[0], end = raw.length, paren = 0, bracket = 0, brace = 0;
      for (let i = 0; i < end; i++) {
        const c = raw[i];
        if (c === ')') paren++; else if (c === '(') paren--;
        else if (c === ']') bracket++; else if (c === '[') bracket--;
        else if (c === '}') brace++; else if (c === '{') brace--;
      }
      while (end > 8) {
        const last = raw[end - 1]!;
        if ('.,;:!?\'"'.includes(last)) { end--; continue; }
        if (last === ')' && paren > 0) { paren--; end--; continue; }
        if (last === ']' && bracket > 0) { bracket--; end--; continue; }
        if (last === '}' && brace > 0) { brace--; end--; continue; }
        break;
      }
      if (end !== raw.length) raw = raw.slice(0, end);
      try {
        const url = new URL(raw);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !seen.has(url.href)) {
          seen.add(url.href);
          links.push({ text: raw, href: url.href, mismatch: false });
        }
      } catch {
        /* Not an absolute web link. */
      }
    }
  }
  const codes = new Set<string>();
  if (extract.includes('codes')) {
    const codeText = visible.replace(PLAIN_URL, ' ');
    for (const kw of codeText.matchAll(/\b(?:code|verification|verify|otp|passcode|one[- ]time|pin)\b/gi)) {
      const around = codeText.slice(Math.max(0, kw.index! - 80), kw.index! + kw[0].length + 80);
      for (const m of around.matchAll(/\b[A-Z0-9]{4,10}\b/gi))
        if (/\d/.test(m[0])) {
          codes.add(m[0]);
          if (codes.size === 5) break;
        }
      if (codes.size === 5) break;
    }
  }
  return { text: visible.trim(), hiddenContent, extract: { codes: [...codes], links } };
}
/**
 * The plain text of a stored message, as it was read before hidden-content stripping was tried on it: its text part as
 * written, or its HTML as text (htmlToPlain) when it has none. Nothing is removed. `hiddenContent` only reports what
 * the stricter reading (displayText, visibleMail) would have removed, as a warning to treat the text as untrusted:
 * that reading blanked ordinary HTML mail and broke non-English text, so it no longer decides what is returned.
 */
export function safeMailText(text: string | null | undefined, html: string | null | undefined): { text: string; hiddenContent: boolean } {
  if (text != null) return { text, hiddenContent: displayText(text) !== text };
  if (!html) return { text: '', hiddenContent: false };
  return { text: htmlToPlain(html), hiddenContent: visibleMail(null, html).hiddenContent };
}
