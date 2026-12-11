import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { deploymentLandscape, hostOfService, installLandscapeSource } from './landscape.ts';

export function readPrivateLandscape(home = process.env.SCK_LANDSCAPE_HOME || process.env.SCK_SERVICE_HOME || join(homedir(), 'Library/Application Support/SurrealCKCompany')): unknown {
  const fail = () => new Error('landscape_not_configured');
  try {
    const dir = join(home, 'private');
    if (!isAbsolute(home) || realpathSync(dir) !== resolve(dir)) throw fail();
    const uid = process.geteuid?.();
    const ds = lstatSync(dir);
    if (uid === undefined || !ds.isDirectory() || ds.uid !== uid || (ds.mode & 0o777) !== 0o700) throw fail();
    const fd = openSync(join(dir, 'company-landscape.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s = fstatSync(fd);
      if (!s.isFile() || s.nlink !== 1 || s.uid !== uid || (s.mode & 0o777) !== 0o600 || s.size > 1048576) throw fail();
      return JSON.parse(readFileSync(fd, 'utf8'));
    } finally { closeSync(fd); }
  } catch { throw fail(); }
}
export function installPrivateLandscapeReader(): void { installLandscapeSource(readPrivateLandscape); }

// Local deployment preflight: fixed statuses only; does not query any service or read credentials.
if (import.meta.main) {
  try {
    installPrivateLandscapeReader();
    const landscape = deploymentLandscape();
    if (!hostOfService(landscape, 'sck-owner-backend')) throw new Error();
    console.log('landscape_config=ok');
  } catch { console.error('landscape_config=not_configured'); process.exitCode = 1; }
}
