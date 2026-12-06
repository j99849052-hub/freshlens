import { homedir } from 'node:os';
import { redactSensitive } from './redact.ts';

/** 日志脱敏：隐藏用户主目录、手机号、邮箱等，避免把本地路径或隐私写进日志。 */
export function redactForLog(value: string): string {
  const home = homedir();
  const withoutHome = home ? value.split(home).join('~') : value;
  return redactSensitive(withoutHome);
}
