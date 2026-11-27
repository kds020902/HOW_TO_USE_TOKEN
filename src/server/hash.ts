import 'server-only';

import { createHash } from 'node:crypto';

/** SPEC 2.1: 해시 입력은 UTF-8 JSON.stringify 배열, 출력은 소문자 64자리 hex */
export function sha256Json(parts: readonly (string | number | boolean | null)[]): string {
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
}
