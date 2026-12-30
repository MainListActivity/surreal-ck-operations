/** Safe, deliberately small Markdown subset for permanent coordination reports.
 * The view renders these data nodes with Preact, never by interpreting raw HTML. */
import { redactText } from '../../../src/ops/redact.ts';

export interface ReportAsset {
  assetId: string;
  filename?: string;
  downloadUrl?: string;
  sha256?: string;
  localHint?: { hostId: string; path: string };
}

/** The only image source accepted is from this report's server-authorized assets.
 * HTTP is never accepted on a production page; same-origin loopback supports local validation. */
export function approvedImage(asset: ReportAsset, pageOrigin: string): string | undefined {
  if (!asset.downloadUrl) return undefined;
  try {
    const u = new URL(asset.downloadUrl);
    if (u.username || u.password || u.hash) return undefined;
    if (u.protocol === 'https:') return u.href;
    if (u.origin === pageOrigin && u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return u.href;
  } catch { /* Malformed URLs are never requested. */ }
  return undefined;
}

export function presentText(value: string): string {
  // Issuance/diagnostic strings aren't useful in an audit display. Never display a
  // login capability, OAuth code, or a signed query string as text or a clickable link.
  return redactText(value)
    .replace(/https?:\/\/[^\s<>"')]*\/(?:api\/)?agent-login(?:[/?#][^\s<>"')]*)?/gi, '[登录链接已隐藏]')
    .replace(/(?:https?:\/\/|\/)[^\s<>"')]*[?&](?:code|access_token|refresh_token|id_token|client_secret|X-Amz-Signature|X-Amz-Credential)=[^\s<>"')]*/gi, '[授权链接已隐藏]')
    .replace(/(\blogin_?url\s*["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[已隐藏]');
}

/** Substitute capabilities BEFORE parsing (including prose/code) so URLs never become visible text. */
export function reportSource(markdown: string, assets: readonly ReportAsset[]): string {
  let display = markdown;
  for (const a of assets) {
    if (typeof a.downloadUrl === 'string' && a.downloadUrl && /^[\w.:-]{1,128}$/.test(a.assetId)) {
      display = display.split(a.downloadUrl).join('asset://' + a.assetId);
    }
  }
  return presentText(display);
}

export type InlineReportPart =
  | { kind: 'text' | 'code'; text: string }
  | { kind: 'strong' | 'em'; text: string; children: InlineReportPart[] }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'image'; text: string; id?: string };
const literal = (text: string): InlineReportPart => ({ kind: 'text', text });
function safeLink(address: string): string | undefined {
  if (presentText(address) !== address) return undefined;
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

/** Images never fall through to external Markdown URLs, data:, relative files or localHint. */
export function inlineReport(text: string): InlineReportPart[] {return parseInline(text,0);}
function parseInline(text:string,depth:number):InlineReportPart[]{
  // Deliberately bounded recursion. Code remains literal, and emphasis
  // children pass through the same protocol/asset rules as outer text.
  if(depth>=8)return [literal(text)];
  const parts:InlineReportPart[]=[];
  const pattern = /(`[^`\n]+`|!\[[^\[\]\n]{0,300}\]\([^\s)\n]+\)|\[[^\[\]\n]{1,300}\]\([^\s)\n]+\)|asset:\/\/[\w.:-]+|\*\*(?:`[^`\n]+`|[^*`\n])+\*\*|__(?:`[^`\n]+`|[^_`\n])+__|\*(?:`[^`\n]+`|[^*`\n])+\*)/g;
  let end = 0;
  for (const m of text.matchAll(pattern)) {
    if (m.index! > end) parts.push(literal(text.slice(end, m.index)));
    const raw = m[0];
    if (raw.startsWith('asset://')) parts.push({ kind: 'image', text: '报告图片', id: raw.slice(8) });
    else if (raw.startsWith('![') || raw.startsWith('[')) {
      const split = raw.indexOf('](');
      const alt = raw.slice(raw.startsWith('!') ? 2 : 1, split);
      const address = raw.slice(split + 2, -1);
      if (raw.startsWith('!') || address.startsWith('asset://')) {
        parts.push({ kind: 'image', text: alt || '报告图片', id: /^asset:\/\/[\w.:-]+$/.test(address) ? address.slice(8) : undefined });
      } else {
        const href = safeLink(address);
        parts.push(href ? { kind: 'link', text: alt, href } : literal(alt));
      }
    } else if (raw.startsWith('`')) parts.push({ kind: 'code', text: raw.slice(1, -1) });
    else if (raw.startsWith('**') || raw.startsWith('__')) {
      const text=raw.slice(2,-2);parts.push({kind:'strong',text,children:parseInline(text,depth+1)});
    } else {
      const text=raw.slice(1,-1);parts.push({kind:'em',text,children:parseInline(text,depth+1)});
    }
    end = m.index! + raw.length;
  }
  if (end < text.length) parts.push(literal(text.slice(end)));
  return parts;
}

export type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph' | 'code' | 'quote'; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: string[] }
  | { kind: 'table'; header: string[]; rows: string[][] };
const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(x => x.trim().replace(/\\\|/g, '|'));
const rule = (line?: string) => !!line && line.includes('|') && cells(line).every(s => /^:?-{3,}:?$/.test(s));
const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const heading = /^\s{0,3}(#{1,6})\s+(.+)$/;
const item = /^\s{0,3}(?:(\d{1,6})[.)]|[-+*])\s+(.*)$/;
const quote = /^\s{0,3}>\s?(.*)$/;

export function blockReport(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let i = 0;
  const atBlock = (n: number) => !lines[n]?.trim() || fence.test(lines[n]) || heading.test(lines[n])
    || item.test(lines[n]) || quote.test(lines[n]) || (lines[n].includes('|') && rule(lines[n + 1]));
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const f = line.match(fence), h = line.match(heading), it = line.match(item);
    if (f) {
      const body: string[] = []; i++;
      const close = new RegExp('^\\s{0,3}' + f[1][0] + '{' + f[1].length + ',}\\s*$');
      while (i < lines.length && !close.test(lines[i])) body.push(lines[i++]);
      if (i < lines.length) i++;
      out.push({ kind: 'code', text: body.join('\n') });
    } else if (h) { out.push({ kind: 'heading', level: h[1].length, text: h[2] }); i++; }
    else if (line.includes('|') && rule(lines[i + 1])) {
      const header = cells(line), rows: string[][] = []; i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]));
      out.push({ kind: 'table', header, rows });
    } else if (it) {
      const ordered = it[1] !== undefined, items = [it[2]]; i++;
      for (; i < lines.length; i++) {
        const m = lines[i].match(item);
        if (!m || ordered !== (m[1] !== undefined)) break;
        items.push(m[2]);
      }
      out.push({ kind: 'list', ordered, start: ordered ? Number(it[1]) : 1, items });
    } else if (quote.test(line)) {
      const body: string[] = [];
      while (i < lines.length && quote.test(lines[i])) body.push(lines[i++].replace(quote, '$1'));
      out.push({ kind: 'quote', text: body.join('\n') });
    } else {
      const body = [lines[i++]];
      while (i < lines.length && !atBlock(i)) body.push(lines[i++]);
      out.push({ kind: 'paragraph', text: body.join('\n') });
    }
  }
  return out;
}
