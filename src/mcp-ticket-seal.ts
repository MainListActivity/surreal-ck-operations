/**
 * MCP verify_auth_ticket 短效密封通道（v0.13.154）。
 *
 * VPS 为每次签发作业生成临时 ECDH 密钥对：公钥随作业 input 下发（非秘密），
 * 私钥仅留在 VPS 进程内存；Mac 执行端用公钥密封票据后，作业落库只含密文，
 * 普通 ops_job / 审计 / 日志全程无明文 ticket。VPS 取回后用内存私钥打开并丢弃密钥。
 *
 * 本模块只依赖 node:crypto，可被 VPS Bun 与 Mac runner 共用；不进入 Worker 图
 * （Worker 不注入 verifyAuthTicket runner）。
 */
import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { CompanyError } from './core-errors.ts';

const CURVE = 'prime256v1';
const INFO = 'mcp-verify-auth-ticket-seal-v1';
const SALT = 'sck-mcp-ticket';

export interface McpTicketDeliverySeal {
  alg: 'ecdh-p256-aes-256-gcm';
  /** VPS 临时公钥（uncompressed，base64）。 */
  publicKey: string;
}

export interface McpSealedTicket {
  alg: 'ecdh-p256-aes-256-gcm';
  /** Mac 临时公钥（uncompressed，base64）。 */
  ephemeralPublicKey: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface McpTicketSealKeypair {
  seal: McpTicketDeliverySeal;
  /** 仅内存持有；禁止写入作业/日志。 */
  open: (sealed: McpSealedTicket) => string;
  dispose: () => void;
}

function fail(message: string): never {
  throw new CompanyError('invalid', message);
}

function deriveKey(shared: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, SALT, INFO, 32));
}

/** VPS：为一次签发作业生成短效密封密钥对；私钥只活在返回的闭包里。 */
export function createMcpTicketSealKeypair(): McpTicketSealKeypair {
  const ecdh = createECDH(CURVE);
  ecdh.generateKeys();
  let privateKey: Buffer | undefined = ecdh.getPrivateKey();
  const publicKey = ecdh.getPublicKey('base64');
  return {
    seal: { alg: 'ecdh-p256-aes-256-gcm', publicKey },
    open(sealed) {
      if (!privateKey) fail('密封私钥已丢弃，拒绝打开');
      if (!sealed || sealed.alg !== 'ecdh-p256-aes-256-gcm') fail('密封票据形态不合法');
      if (typeof sealed.ephemeralPublicKey !== 'string' || !sealed.ephemeralPublicKey) fail('缺少 ephemeralPublicKey');
      if (typeof sealed.iv !== 'string' || typeof sealed.tag !== 'string' || typeof sealed.ciphertext !== 'string') {
        fail('密封票据字段不完整');
      }
      const local = createECDH(CURVE);
      local.setPrivateKey(privateKey);
      let shared: Buffer;
      try {
        shared = local.computeSecret(Buffer.from(sealed.ephemeralPublicKey, 'base64'));
      } catch {
        fail('无法与执行端协商密封密钥');
      }
      const key = deriveKey(shared);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
        decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
        // AAD 绑定算法名，防跨协议重放。
        decipher.setAAD(Buffer.from(INFO));
        return Buffer.concat([
          decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
          decipher.final(),
        ]).toString('utf8');
      } catch {
        fail('密封票据无法认证解密');
      }
    },
    dispose() {
      if (privateKey) privateKey.fill(0);
      privateKey = undefined;
    },
  };
}

/** Mac：用 VPS 下发的公钥密封明文票据；返回值可安全写入普通作业库。 */
export function sealMcpTicket(plaintext: string, delivery: McpTicketDeliverySeal): McpSealedTicket {
  if (!plaintext || plaintext.length > 8192) fail('票据长度不合法');
  if (!delivery || delivery.alg !== 'ecdh-p256-aes-256-gcm' || typeof delivery.publicKey !== 'string' || !delivery.publicKey) {
    fail('deliverySeal 不合法');
  }
  const ecdh = createECDH(CURVE);
  ecdh.generateKeys();
  let shared: Buffer;
  try {
    shared = ecdh.computeSecret(Buffer.from(delivery.publicKey, 'base64'));
  } catch {
    fail('无法与网关协商密封密钥');
  }
  const key = deriveKey(shared);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(INFO));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'ecdh-p256-aes-256-gcm',
    ephemeralPublicKey: ecdh.getPublicKey('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

/** 解析作业 input 中的 deliverySeal；缺省或脏项返回 undefined（由调用方 fail-closed）。 */
export function mcpTicketDeliverySealOf(raw: unknown): McpTicketDeliverySeal | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (row.alg !== 'ecdh-p256-aes-256-gcm') return undefined;
  if (typeof row.publicKey !== 'string' || !row.publicKey || row.publicKey.length > 512) return undefined;
  try {
    // 校验能被 ECDH 识别的公钥形态。
    const probe = createECDH(CURVE);
    probe.generateKeys();
    probe.computeSecret(Buffer.from(row.publicKey, 'base64'));
  } catch {
    return undefined;
  }
  return { alg: 'ecdh-p256-aes-256-gcm', publicKey: row.publicKey };
}

export function isMcpSealedTicket(value: unknown): value is McpSealedTicket {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.alg === 'ecdh-p256-aes-256-gcm'
    && typeof row.ephemeralPublicKey === 'string'
    && typeof row.iv === 'string'
    && typeof row.tag === 'string'
    && typeof row.ciphertext === 'string';
}
