/** Node-only native runner adapter. All user paths have already been
 * resolved to an owner-registered source. No shell, absolute child open,
 * create, write, or arbitrary native symbol is exposed. */
import { constants, closeSync, fstatSync, openSync, readSync, type Stats } from 'node:fs';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { CompanyError } from '../core-errors.ts';
import { safeRegisteredPath } from './controlled-command.ts';

export type ControlledFileNeed='safe_log_source'|'safe_file_root'|'isolated_repository';
export const fileUnavailable=(need:ControlledFileNeed):never=>{throw new CompanyError('not_configured','缺少可信登记路径、目录链或安全源证明',false,{need:[need]});};
const identity=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino;
const owner=(s:Stats)=>typeof process.getuid==='function'&&process.getuid()!==0&&(s.uid===0||s.uid===process.getuid())&&(s.mode&0o022)===0;
const plain=(s:Stats,kind:'file'|'directory'|'either')=>owner(s)&&!s.isSymbolicLink()&&
  (kind==='file'?s.isFile():kind==='directory'?s.isDirectory():s.isFile()||s.isDirectory())&&(!s.isFile()||s.nlink===1);
const noFollow=constants.O_NOFOLLOW;
const directory=constants.O_DIRECTORY;
const nonblock=constants.O_NONBLOCK;
// O_CLOEXEC is not exported by Node fs.constants on all Bun builds.
// Linux and Darwin use these distinct native values. F_GETFD additionally
// verifies the flag on every native descriptor before use.
const cloexec=process.platform==='linux'?0x80000:0x1000000;
const flags=(dir:boolean)=>constants.O_RDONLY|noFollow|nonblock|cloexec|(dir?directory:0);
type Native={
  openChild(fd:number,name:string,dir:boolean):number;
  readLink(fd:number,name:string):string;
  list(fd:number,limit:number):{rows:{name:string;type:number}[];truncated:boolean};
};
let nativePromise:Promise<Native>|undefined;
async function native():Promise<Native>{
  if(!nativePromise)nativePromise=(async()=>{
    if(!['linux','darwin'].includes(process.platform)||!['x64','arm64'].includes(process.arch)||
      !Number.isInteger(noFollow)||!noFollow||!Number.isInteger(directory)||!directory||
      !Number.isInteger(nonblock)||!nonblock||typeof process.getuid!=='function'||process.getuid()===0)throw Error('unsupported native file adapter');
    const {dlopen,FFIType,ptr,read,toArrayBuffer}=await import('bun:ffi');
    const t=FFIType;
    const nativeSymbols={
      openat:{args:[t.i32,t.ptr,t.i32],returns:t.i32},
      readlinkat:{args:[t.i32,t.ptr,t.ptr,t.u64],returns:t.i64_fast},
      fcntl:{args:[t.i32,t.i32],returns:t.i32},
      fdopendir:{args:[t.i32],returns:t.ptr},
      closedir:{args:[t.ptr],returns:t.i32},
      readdir:{args:[t.ptr],returns:t.ptr},
      errno:{args:[],returns:t.ptr},
    } as const;
    // Darwin x86_64's 64-bit-inode dirent entry point is suffixed; arm64
    // uses the modern layout only. Missing symbol -> fail closed.
    const darwin=process.platform==='darwin';
    const libPath=darwin?'/usr/lib/libSystem.B.dylib':'libc.so.6';
    const lib=dlopen(libPath,{
      openat:nativeSymbols.openat,readlinkat:nativeSymbols.readlinkat,fcntl:nativeSymbols.fcntl,
      fdopendir:nativeSymbols.fdopendir,closedir:nativeSymbols.closedir,
    });
    const s=lib.symbols;
    const readEntry=darwin&&process.arch==='x64'?dlopen(libPath,{'readdir$INODE64':nativeSymbols.readdir}).symbols['readdir$INODE64']:
      dlopen(libPath,{readdir:nativeSymbols.readdir}).symbols.readdir;
    const errno=darwin?dlopen(libPath,{__error:nativeSymbols.errno}).symbols.__error:
      dlopen(libPath,{__errno_location:nativeSymbols.errno}).symbols.__errno_location;
    const component=(name:string)=>{
      // Only one child component; '.' is used internally for a fresh
      // directory stream, never caller-controlled '.' or '..'.
      if(!name||name==='..'||name.includes('/')||name.includes('\0')||Buffer.byteLength(name)>255)throw Error('invalid path component');
      return Buffer.from(name+'\0');
    };
    const openChild=(fd:number,name:string,dir:boolean)=>{
      const bytes=component(name);
      const child=s.openat(fd,ptr(bytes),flags(dir));
      if(child<0)throw Error('openat refused');
      // POSIX F_GETFD=1; FD_CLOEXEC=1. Avoid inheriting held file descriptors.
      const fdFlags=s.fcntl(child,1);if(fdFlags<0||(fdFlags&1)!==1){closeSync(child);throw Error('close-on-exec missing');}
      return child;
    };
    return {
      openChild,
      readLink(fd,name){
        const bytes=component(name),buf=Buffer.alloc(4096);
        const n=Number(s.readlinkat(fd,ptr(bytes),ptr(buf),buf.length));
        if(!Number.isSafeInteger(n)||n<1||n>=buf.length)throw Error('readlinkat refused');
        return buf.subarray(0,n).toString('utf8');
      },
      list(fd,limit){
        const copy=openChild(fd,'.',true);
        const stream=s.fdopendir(copy);
        if(!stream){closeSync(copy);throw Error('fdopendir refused');}
        const rows:{name:string;type:number}[]=[];
        const seen=new Set<string>();
        try{
          for(;;){
            const errorPtr=errno();if(!errorPtr)throw Error('errno unavailable');
            new Int32Array(toArrayBuffer(errorPtr,0,4))[0]=0;
            const p=readEntry(stream);
            if(!p){if(read.i32(errorPtr)!==0)throw Error('directory stream failed');break;}
            // POSIX 64-bit dirent: macOS d_reclen at 16, d_namlen
            // at 18, d_type at 20, d_name at 21. Linux d_reclen at
            // 16, d_type at 18, d_name at 19. Read only the record's
            // documented, bounded name area. Never inspect other memory.
            const reclen=read.u16(p,16),offset=darwin?21:19;
            if(reclen<=offset||reclen>4096)throw Error('unsupported directory entry layout');
            const bytes=Buffer.from(toArrayBuffer(p,offset,Math.min(reclen-offset,1024)));
            const end=bytes.indexOf(0);
            if(end<0||end>255||(darwin&&read.u16(p,18)!==end))throw Error('invalid directory entry layout');
            const name=bytes.subarray(0,end).toString('utf8');
            const type=read.u8(p,darwin?20:18);
            if(!name||name.includes('/')||seen.has(name))throw Error('invalid directory entry');
            seen.add(name);
            if(name==='.'||name==='..')continue;
            if(rows.length>=limit)return {rows,truncated:true};
            rows.push({name,type});
          }
          return {rows,truncated:false};
        }finally{s.closedir(stream);}
      },
    };
  })();
  return nativePromise;
}
type Anchor={path:string;fd:number;before:Stats};
export interface HeldPath {
  path:string;before:Stats;
  verify():Stats;
  read(max:number,tail?:boolean):{bytes:Buffer;truncatedStart:boolean};
  list(limit:number):{rows:{name:string;type:number}[];truncated:boolean};
  readChildLink(name:string):string;
  close():void;
}
/** Hold every ancestor and open each next component relative to the
 * already checked parent's fd. An attacker cannot redirect an open by
 * swapping an ancestor path string. Verify the actual name/inode chain
 * before and after reading, and do not release any result on mismatch. */
export async function holdRegisteredPath(path:string,kind:'file'|'directory'|'either',need:ControlledFileNeed,expected:readonly HeldPath[]=[]):Promise<HeldPath>{
  if((path!=='/'&&(!safeRegisteredPath(path)||resolve(path)!==path))||typeof process.getuid!=='function'||process.getuid()===0)return fileUnavailable(need);
  const nodes:Anchor[]=[];
  let closed=false;
  const close=()=>{if(!closed){closed=true;for(const node of nodes.reverse()){try{closeSync(node.fd);}catch{}}}};
  try{
    const api=await native();
    const root=openSync('/',flags(true));
    nodes.push({path:'/',fd:root,before:fstatSync(root)});
    if(!plain(nodes[0]!.before,'directory'))return fileUnavailable(need);
    let current='';
    const parts=path==='/'?[]:path.split('/').slice(1);
    for(let i=0;i<parts.length;i++){
      const piece=parts[i]!,parent=nodes.at(-1)!;
      current+='/'+piece;
      const requested=i===parts.length-1?kind:'directory';
      const prior=lstatSync(current);
      if(!plain(prior,requested)||realpathSync(current)!==current)return fileUnavailable(need);
      const fd=api.openChild(parent.fd,piece,prior.isDirectory());
      let actual:Stats;
      try{actual=fstatSync(fd);}catch(e){closeSync(fd);throw e;}
      nodes.push({path:current,fd,before:actual});
      if(!identity(prior,actual)||!plain(actual,requested))return fileUnavailable(need);
    }
    const target=nodes.at(-1)!;
    if(!plain(target.before,kind))return fileUnavailable(need);
    const verify=()=>{
      if(closed)return fileUnavailable(need);
      // Match the exact separately held registered root, not merely its
      // current name. This closes a root-replacement/restoration gap.
      for(const anchor of expected){const node=nodes.find(v=>v.path===anchor.path);
        if(!node||!identity(node.before,anchor.before))return fileUnavailable(need);anchor.verify();}
      for(let i=0;i<nodes.length;i++){
        const node=nodes[i]!,requested=i===nodes.length-1?kind:'directory';
        const named=lstatSync(node.path),actual=fstatSync(node.fd);
        if(!identity(node.before,named)||!identity(node.before,actual)||!plain(named,requested)||
          !plain(actual,requested)||realpathSync(node.path)!==node.path)return fileUnavailable(need);
      }
      return fstatSync(target.fd);
    };
    verify();
    return {
      path:target.path,before:target.before,verify,close,
      read(max,tail=false){
        if(!target.before.isFile()||!Number.isSafeInteger(max)||max<1||max>64*1024)return fileUnavailable(need);
        const initial=verify(),size=initial.size;
        if(!Number.isSafeInteger(size)||size<0||(!tail&&size>max))return fileUnavailable(need);
        const offset=tail?Math.max(0,size-max):0,buf=Buffer.alloc(size-offset);
        let n=0;
        while(n<buf.length){const got=readSync(target.fd,buf,n,buf.length-n,offset+n);if(!got)break;n+=got;}
        const after=verify();
        if(n!==buf.length||after.size!==size||after.mtimeMs!==initial.mtimeMs||after.ctimeMs!==initial.ctimeMs)return fileUnavailable(need);
        return {bytes:buf,truncatedStart:offset>0};
      },
      list(limit){
        if(!target.before.isDirectory()||!Number.isSafeInteger(limit)||limit<1||limit>500)return fileUnavailable(need);
        const initial=verify(),result=api.list(target.fd,limit),after=verify();
        if(after.mtimeMs!==initial.mtimeMs||after.ctimeMs!==initial.ctimeMs)return fileUnavailable(need);
        return result;
      },
      readChildLink(name){if(!target.before.isDirectory()||!name||dirname('/'+name)!=='/')return fileUnavailable(need);verify();const result=api.readLink(target.fd,name);verify();return result;},
    };
  }catch(error){close();if(error instanceof CompanyError)throw error;return fileUnavailable(need);}
}
// Symlink permission bits are not the target's permissions on POSIX. Only
// the explicitly registered current link is handled, via checked parent fd.
export function stableSymlinkOwner(info:Stats):boolean{return info.isSymbolicLink()&&typeof process.getuid==='function'&&process.getuid()!==0&&
  (info.uid===0||info.uid===process.getuid())&&info.nlink===1;}
export function sameControlledInode(a:Stats,b:Stats):boolean{return identity(a,b);}
