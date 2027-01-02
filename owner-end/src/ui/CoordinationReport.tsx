import { useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { Dialog } from './common.tsx';
import { approvedImage, blockReport, inlineReport, presentText, reportSource, type ReportAsset, type InlineReportPart } from './coordination-report.ts';
import { reportLocalText } from './local-time.ts';

function ReportImage({ asset, alt, show }: { asset?: ReportAsset; alt: string; show(src: string, alt: string): void }) {
  const [failed, setFailed] = useState(false);
  const src = asset && approvedImage(asset, location.origin);
  if (!src || failed) return <span class="ct-image-fallback" role="note">
    {alt} · {failed ? '图片加载失败或链接已过期，请刷新详情' : '图片不可用或未关联此报告'}（正文保留）</span>;
  return <button type="button" class="ct-image-button" aria-label={'放大图片：' + alt} onClick={() => show(src, alt)}>
    <img src={src} alt={alt} decoding="async" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
  </button>;
}

/** Render only this finite AST into Preact VNodes. No raw HTML interpretation. */
export function renderReportInline(line:string,byId:ReadonlyMap<string,ReportAsset>=new Map(),
  show:(src:string,alt:string)=>void=()=>{}, renderText:(value:string)=>string=s=>s):ComponentChildren[] {
  const render=(parts:InlineReportPart[]):ComponentChildren[]=>parts.map((p,i)=>{
    switch(p.kind){
      case 'image':return <ReportImage key={String(byId.get(p.id??'')?.downloadUrl)+i} asset={byId.get(p.id??'')} alt={p.text} show={show}/>;
      case 'code':return <code key={i}>{p.text}</code>;
      case 'strong':return <strong key={i}>{render(p.children)}</strong>;
      case 'em':return <em key={i}>{render(p.children)}</em>;
      case 'link':return <a key={i} href={p.href} target="_blank" rel="noopener noreferrer">{renderText(p.text)}</a>;
      default:return renderText(p.text);
    }
  });
  return render(inlineReport(line));
}

export function CoordinationReport({ markdown, assets = [], localizeInstants = false, projectSection }: {
  markdown: string; assets?: ReportAsset[]; localizeInstants?: boolean; projectSection?: string;
}) {
  const [preview, setPreview] = useState<{ src: string; alt: string; failed?: boolean } | null>(null);
  const byId = new Map(assets.map(a => [a.assetId, a]));
  const show = (src: string, alt: string) => setPreview({ src, alt });
  const spans = (line:string)=>renderReportInline(line,byId,show,localizeInstants ? reportLocalText : undefined);
  const original = blockReport(reportSource(markdown, assets));
  // A project selection never guesses membership from a substring of narrative.
  // Only explicit project headings delimit prose. Code fences are AST code nodes.
  let level = 0;
  const blocks = projectSection === undefined ? original : original.filter(block => {
    if (block.kind === 'heading') {
      if (level && block.level <= level) level = 0;
      const name = block.text.trim().replace(/^项目\s*[：:]\s*/, '').replace(/^`([^`]+)`$/, '$1');
      if (name === projectSection) level = block.level;
    }
    return level !== 0;
  });
  return <div class="ct-report">
    {projectSection!==undefined&&!blocks.length&&<p class="hint">本版正文未用该项目作为分节标题；切回「全公司」可读完整原文。</p>}
    {blocks.map((b, i) => {
      switch (b.kind) {
        case 'heading': { const Heading = (['h3', 'h4', 'h5', 'h6', 'h6', 'h6'] as const)[b.level - 1]; return <Heading key={i}>{spans(b.text)}</Heading>; }
        case 'list': {
          const rows = b.items.map((x, j) => <li key={j}>{spans(x)}</li>);
          return b.ordered ? <ol key={i} start={b.start}>{rows}</ol> : <ul key={i}>{rows}</ul>;
        }
        case 'quote': return <blockquote key={i}>{spans(b.text)}</blockquote>;
        case 'code': return <pre key={i}><code>{b.text}</code></pre>;
        case 'table': return <div key={i} class="ct-table-scroll" tabIndex={0} aria-label="报告表格"><table>
          <thead><tr>{b.header.map((c, j) => <th key={j} scope="col">{spans(c)}</th>)}</tr></thead>
          <tbody>{b.rows.map((r, j) => <tr key={j}>{r.map((c,k) => <td key={k}>{spans(c)}</td>)}</tr>)}</tbody>
        </table></div>;
        default: return <p key={i}>{spans(b.text)}</p>;
      }
    })}
    {assets.length > 0 && <details class="ct-asset-details"><summary>附件信息（{assets.length}）</summary>
      <ul>{assets.map(a => <li key={a.assetId}><strong>{presentText(a.filename ?? '报告图片')}</strong>
        {!a.downloadUrl && <span class="hint"> · 当前无可用预览</span>}
        {a.sha256 && <small>SHA-256：<code>{a.sha256}</code></small>}
        {a.localHint && <small>同机位置：{presentText(a.localHint.hostId)} · <code>{presentText(a.localHint.path)}</code></small>}
      </li>)}</ul></details>}
    {preview && <Dialog wide title={preview.alt} onClose={() => setPreview(null)}>
      {preview.failed ? <p class="ct-image-fallback">图片加载失败，请关闭预览后刷新详情。</p> :
        <img class="ct-preview-img" src={preview.src} alt={preview.alt} referrerPolicy="no-referrer" onError={() => setPreview({ ...preview, failed: true })} />}
    </Dialog>}
  </div>;
}
