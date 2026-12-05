import type { FeedbackInput } from './feedback.ts';

export const TRIAL_PROJECT = 'surreal_ck';
const trialPages = [
  'https://www.maplayer.top/trial/',
  'https://www.maplayer.top/zh/trial/',
  'https://www.maplayer.top/early-access/',
] as const;
const allowedPages: ReadonlySet<string> = new Set(trialPages);
type TrialApplication = FeedbackInput & { page: (typeof trialPages)[number]; version: '' };

export const isTrialRequestKey = (key: string): boolean =>
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(key);

/** 对照官网转发格式及来源，兼容中文试用的旧入口 /trial/。 */
export function isTrialApplication(project: string, body: unknown): body is TrialApplication {
  if (project !== TRIAL_PROJECT || !body || typeof body !== 'object') return false;
  const { requestKey, page, text, contact, version } = body as Partial<FeedbackInput>;
  return typeof page === 'string' && allowedPages.has(page)
    && typeof requestKey === 'string' && isTrialRequestKey(requestKey)
    && version === ''
    && typeof text === 'string' && /^官网试用申请\n机构：[\s\S]+\n场景：.+$/u.test(text)
    && typeof contact === 'string' && /^联系人：[\s\S]+\n联系方式：[\s\S]+$/u.test(contact);
}

export function trialApplicationDescription(application: TrialApplication): string {
  const path = new URL(application.page).pathname;
  return path === '/early-access/'
    ? `官网早期体验申请，语言 en，来源页 ${path}`
    : `官网试用申请，语言 zh，来源页 ${path}`;
}
