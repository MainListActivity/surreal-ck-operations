export const SCENES = ['company.self_upgrade','product.iterate','product.ops'] as const;
export type Scope=typeof SCENES[number];
export type Layer='global'|'scene'|'project';
export interface Layers {global:string;scenes:Partial<Record<Scope,string>>;projects:Record<string,string>;executor?:{global:string;projects:Record<string,string>}}
export interface PlaybookView {
  version:number;hash:string;coordinatorRules?:string;updatedAt:string|null;updatedBy:string|null;current:Layers;defaults:Layers;projectIds:string[];
  preview:{playbookMarkdown:string;playbookVersion:number;playbookHash:string};
}
export interface Target {layer:Layer;key?:string}
export function layerText(doc:Layers,target:Target):string {
  if(target.layer==='global')return doc.global;
  const values:Record<string,string|undefined>=target.layer==='scene'?doc.scenes:doc.projects;
  return target.key&&Object.hasOwn(values,target.key)?values[target.key]??'':'';
}
/** Match the seat's wire representation exactly. The browser's draft preview is
 * plain text only; the server computes the authoritative version and saved hash. */
export function previewDraft(doc:Layers,scope:Scope,projects:readonly string[],draft?:{target:Target;value:string},extra?:{builtinGlobal:string;rules:string}):string {
  const read=(target:Target)=>draft&&draft.target.layer===target.layer&&draft.target.key===target.key?draft.value:layerText(doc,target);
  const global=read({layer:'global'});
  return [global,...(extra&&global!==extra.builtinGlobal?[extra.rules]:[]),read({layer:'scene',key:scope}),...[...new Set(projects)].sort().map(key=>read({layer:'project',key}))]
    .filter(s=>s.length>0).join('\n\n');
}
export const limitFor=(layer:Layer)=>layer==='global'?4000:2000;
export function draftError(layer:Layer,value:string) {
  if(!value.trim()) return '内容不能为空。要删除叠加内容，请使用「恢复此层默认」。';
  return Array.from(value).length>limitFor(layer)?'文字已超过该层上限。':'';
}
