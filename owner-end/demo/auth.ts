// 仅由 demo/server.ts 的构建别名加载，生产构建不引用此模块。
export const CALLBACK_PATH='/demo-login';
const key='sck.design.logged-in';
export async function beginLogin(origin:string){sessionStorage.setItem(key,'yes');return origin+'/?design-login='+crypto.randomUUID()+'#board';}
export async function completeLogin(){return {ok:true} as const;}
// Preview authentication is deliberately ephemeral and uses only its own marker.
export function currentSession(){return sessionStorage.getItem(key)==='yes'?{accessToken:'local-demo-only',expiresAt:Number.MAX_SAFE_INTEGER}:undefined;}
export function needsRefresh(){return false;}
export async function accessToken(){return currentSession()?.accessToken;}
export function clearSession(){sessionStorage.removeItem(key);}
export const signOutLocal=clearSession;
export function parseMeFromToken(token:string){
  if(token==='local-demo-only')return {ok:true as const,me:{sub:'设计预览',roles:['Owner'],exp:Math.floor(Date.now()/1000)+86400}};
  return {ok:false as const,code:'unauthorized' as const};
}
export type Fetcher=(input:string,init?:RequestInit)=>Promise<Response>;

// Isolated design preview must not join the production owner-session channel.
export function openOwnerTabRelay(){return {recover:async()=>false,cancel(){},signout(){},close(){}};}

export const LOGIN_LABEL="进入本地设计预览";
export const LOGIN_HINT="使用静态示例数据，无需账号，不连接身份服务或生产库。";
