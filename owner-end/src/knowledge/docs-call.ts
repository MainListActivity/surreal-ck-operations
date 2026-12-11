import { CompanyError } from '../../../src/core-errors.ts';
import { DocsError } from './docs-service.ts';

export async function docsCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    switch (error instanceof DocsError ? error.code : 'unavailable') {
      case 'invalid':
      case 'content_denied': throw new CompanyError('invalid', '文档请求无效');
      case 'forbidden': throw new CompanyError('forbidden', '文档操作未获授权');
      case 'not_found': throw new CompanyError('not_found', '未找到文档');
      case 'conflict': throw new CompanyError('conflict', '文档操作冲突');
      default: throw new CompanyError('unavailable', '文档服务不可用');
    }
  }
}
