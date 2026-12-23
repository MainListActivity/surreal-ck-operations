import { CompanyError } from '../../../src/core-errors.ts';
import { DocsError, type DocsField } from './docs-service.ts';

const fieldMessages = {
  arguments: '请求参数不合格，请按工具 schema 提供字段',
  docId: 'docId 必须为小写 UUID', draftId: 'draftId 必须为小写 UUID',
  requestKey: 'requestKey 必须为小写 UUID',
  ledger: 'ledger 必须为 decision 或 dispatch',
  baseVersion: 'baseVersion 不合格；新建文档传 0，更新传当前版本号', version: 'version 不合格',
  title: 'title 不合格，请核对类型、单行要求与长度', body: 'body 不合格，请核对类型与长度',
  query: 'query 不合格，请核对类型、长度与有效检索词', limit: 'limit 不合格，请核对整数范围',
} as const satisfies Record<DocsField, string>;

// Only a closed catalogue can cross the document audit boundary. Never attach
// a rejected value, arbitrary property name, scanner detail or upstream message.
export class DocsClientError extends CompanyError {
  readonly category: 'invalid_field' | 'content_denied';
  readonly field?: DocsField;
  constructor(kind: 'invalid' | 'content_denied', field?: DocsField) {
    const safeField = field && Object.hasOwn(fieldMessages, field) ? field : 'arguments';
    super('invalid', kind === 'content_denied' ? '内容被拒' : fieldMessages[safeField]);
    this.category = kind === 'content_denied' ? 'content_denied' : 'invalid_field';
    if (kind === 'invalid') this.field = safeField;
  }
}

export async function docsCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    switch (error instanceof DocsError ? error.code : 'unavailable') {
      case 'invalid': throw new DocsClientError('invalid', error instanceof DocsError ? error.field : undefined);
      case 'content_denied': throw new DocsClientError('content_denied');
      case 'forbidden': throw new CompanyError('forbidden', '文档操作未获授权');
      case 'not_found': throw new CompanyError('not_found', '未找到文档');
      case 'conflict': throw new CompanyError('conflict', '文档操作冲突');
      default: throw new CompanyError('unavailable', '文档服务不可用');
    }
  }
}
