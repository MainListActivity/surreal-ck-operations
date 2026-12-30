import { describe, expect, test } from 'bun:test';
import { makeOwnerRelay } from '../src/ui/owner-tab-relay.ts';
import { parseMeFromToken, type Session } from '../src/ui/auth.ts';

const origin = 'https://owner.fixture.test';
function bus() {
  const channels = new Set<TestChannel>();
  const sent: Record<string, unknown>[] = [];
  class TestChannel extends EventTarget {
    constructor() { super(); channels.add(this); }
    postMessage(value: Record<string, unknown>) {
      sent.push(value);
      queueMicrotask(() => {
        for (const other of channels) if (other !== this) other.dispatchEvent(new MessageEvent('message', { data: structuredClone(value), origin }));
      });
    }
    close() { channels.delete(this); }
  }
  const make = () => new TestChannel() as unknown as BroadcastChannel;
  return { make, sent };
}
const NO_DELAY = () => new Promise<void>(resolve => setTimeout(resolve, 0));
function jwt(sub: string, owner: boolean, exp: number) {
  const json = { sub, ac: owner ? 'owner' : 'agent', rl: [owner ? 'Owner' : 'Agent'], exp };
  return 'fixture.' + Buffer.from(JSON.stringify(json)).toString('base64url') + '.fixture';
}
function sample(owner = true, exp = Math.floor(Date.now()/1000)+1800): Session {
  return { accessToken: jwt('tab-test', owner, exp), refreshToken: 'fixture-only-private-renewal', expiresAt: exp * 1000 };
}
function tab(channel: BroadcastChannel, initial?: Session, verify: (s: Session, signal: AbortSignal) => Promise<boolean> = async () => true) {
  let current = initial, signouts = 0, checks = 0;
  const relay = makeOwnerRelay(channel, {
    origin, read: () => current, store: s => { current = s; }, parse: parseMeFromToken,
    verify: async (s, _me, signal) => { checks++; return verify(s, signal); },
    loggedOut() { signouts++; current = undefined; },
  });
  return { relay, session: () => current, signouts: () => signouts, checks: () => checks };
}

describe('老板端短期、同源、每请求密封的标签页接力', () => {
  test('加密往返：新标签仅在权威校验成功后接收短期凭据；同频道观察者无可复用凭据', async () => {
    const b=bus(), source=sample(), a=tab(b.make(), source), fresh=tab(b.make());
    try {
      expect(await fresh.relay.recover()).toBe(true);
      expect(fresh.session()).toEqual({ accessToken: source.accessToken, expiresAt: source.expiresAt });
      expect(a.session()?.refreshToken).toBe(source.refreshToken);
      expect(fresh.checks()).toBe(1);
      expect(b.sent.map(m=>m.type)).toEqual(['session_request','session_response']);
      expect(b.sent[0]!.recipient).not.toHaveProperty('d');
      expect(b.sent[1]!.nonce).toBe(b.sent[0]!.nonce);
      expect(typeof b.sent[1]!.sealed).toBe('string');
      expect((b.sent[1]!.sealed as string).split('.')).toHaveLength(5);
      expect(JSON.stringify(b.sent)).not.toContain(source.accessToken);
      expect(JSON.stringify(b.sent)).not.toContain(source.refreshToken!);
    } finally { a.relay.close(); fresh.relay.close(); }
  });
  test('无会话、非老板、JWT 或本地会话任一已过期均不答复；过窗口普通登录', async () => {
    const now=Date.now();
    for (const s of [undefined, sample(false), sample(true, Math.floor(now/1000)-1), {...sample(), expiresAt:now-10}]) {
      const b=bus(), a=tab(b.make(),s), fresh=tab(b.make());
      try {
        expect(await fresh.relay.recover()).toBe(false);
        expect(fresh.session()).toBeUndefined();expect(fresh.checks()).toBe(0);
        expect(b.sent.map(m=>m.type)).toEqual(['session_request']);
      } finally { a.relay.close();fresh.relay.close(); }
    }
  });
  test('有本地会话不发请求；后端不认可的候选也绝不保存', async () => {
    const b=bus(), a=tab(b.make(),sample()), fresh=tab(b.make(),undefined,async()=>false);
    try {
      expect(await a.relay.recover()).toBe(false);expect(b.sent.length).toBe(0);
      expect(await fresh.relay.recover()).toBe(false);expect(fresh.checks()).toBe(1);expect(fresh.session()).toBeUndefined();
    } finally { a.relay.close();fresh.relay.close(); }
  });
  test('错 origin、错 nonce、明文孤立 response 及晚到旧消息没有身份效果',async()=>{
    const b=bus(), c=b.make(), f=tab(c), nonce=crypto.randomUUID();
    try {
      const pending=f.relay.recover();
      c.dispatchEvent(new MessageEvent('message',{origin:'https://other.fixture.test',data:{type:'signout'}}));
      c.dispatchEvent(new MessageEvent('message',{origin,data:{type:'session_response',nonce,session:sample()}}));
      expect(await pending).toBe(false);
      c.dispatchEvent(new MessageEvent('message',{origin,data:{type:'session_response',nonce:b.sent[0]!.nonce,session:sample()}}));
      expect(f.checks()).toBe(0);expect(f.signouts()).toBe(0);expect(f.session()).toBeUndefined();
    }finally{f.relay.close();}
  });
  test('登出同步，不回声、不中途重新提交会话；取消或卸载期间的权威校验结果也不得复活', async () => {
    for (const event of ['signout','cancel','unmount']) {
      const b=bus(), a=tab(b.make(),sample());
      let finish!:()=>void, notify!:()=>void, aborted=false;
      const checking=new Promise<void>(resolve=>notify=resolve), paused=new Promise<void>(resolve=>finish=resolve);
      const f=tab(b.make(),undefined,async(_s,signal)=>{
        notify();await paused;aborted=signal.aborted;return true;
      });
      try{
        const pending=f.relay.recover();
        await checking;
        if(event==='signout') a.relay.signout();
        else if(event==='cancel') f.relay.cancel();
        else f.relay.close();
        expect(await pending).toBe(false);
        finish(); await NO_DELAY();
        expect(f.session()).toBeUndefined();expect(aborted).toBe(true);
        expect(f.signouts()).toBe(event==='signout'?1:0);
        expect(b.sent.filter(m=>m.type==='signout').length).toBe(event==='signout'?1:0);
      }finally{a.relay.close();f.relay.close();}
    }
  });
  test('已成功接力的多个标签同时登出，均清空；其刷新身份不在频道中', async()=>{
    const b=bus(), a=tab(b.make(),sample()), f=tab(b.make()), g=tab(b.make());
    try{
      expect(await Promise.all([f.relay.recover(),g.relay.recover()])).toEqual([true,true]);
      a.relay.signout();await NO_DELAY();
      expect(f.session()).toBeUndefined();expect(g.session()).toBeUndefined();
      expect(f.signouts()).toBe(1);expect(g.signouts()).toBe(1);
    }finally{a.relay.close();f.relay.close();g.relay.close();}
  });
});
