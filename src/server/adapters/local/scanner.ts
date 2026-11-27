import 'server-only';

import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ErrorCode, Provider } from '@/domain/types';
import { hashParts } from './common';
import type { LocalParser } from './index';
import { MAX_LINE_BYTES } from './jsonl';

// 로컬 로그 root 해석 · 안전한 파일 탐색 · 바이트 읽기 (SPEC 2.5)
// - 기본 root: 홈 아래 .claude / .codex / .gemini (gpt 키는 Codex root)
// - root 아래 심볼릭 링크·junction·reparse 경로는 따라가지 않고, realpath 로 경계를 검사한다
// - 재귀 깊이 16, 정렬된 목록 최대 10,000개, 파일 상한 128 MiB(JSON 32 MiB), sync 당 읽기 예산 512 MiB

export type ScanLimits = {
  maxDepth: number;
  maxFiles: number;
  maxLineBytes: number;
  maxFileBytes: number;
  maxJsonBytes: number;
  budgetBytes: number;
};

export const DEFAULT_SCAN_LIMITS: ScanLimits = {
  maxDepth: 16,
  maxFiles: 10_000,
  maxLineBytes: MAX_LINE_BYTES,
  maxFileBytes: 128 * 1024 * 1024,
  maxJsonBytes: 32 * 1024 * 1024,
  budgetBytes: 512 * 1024 * 1024,
};

const ROOT_DIR: Record<Provider, string> = { claude: '.claude', gpt: '.codex', gemini: '.gemini' };

export function defaultLocalRoot(homeDir: string, provider: Provider, platform: NodeJS.Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return p.join(homeDir, ROOT_DIR[provider]);
}

export function effectiveLocalRoot(
  configured: string | null,
  homeDir: string,
  provider: Provider,
  platform: NodeJS.Platform,
): string {
  return configured ?? defaultLocalRoot(homeDir, provider, platform);
}

export function isDirectorySync(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 비교용 canonical 경로: Windows 는 대소문자 정규화 */
export function canonicalKey(realPath: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? realPath.toLowerCase() : realPath;
}

export function fileItemKey(provider: Provider, canonicalPathKey: string): string {
  return hashParts([1, provider, canonicalPathKey]);
}

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

export type RootCheck = { ok: true; realRoot: string } | { ok: false; code: Extract<ErrorCode, 'LOG_ROOT_MISSING' | 'LOG_ACCESS_DENIED'> };

/** root 탐색 가능 여부 (파일 usage 는 읽지 않는다) */
export async function checkRoot(root: string): Promise<RootCheck> {
  try {
    const st = await fs.promises.stat(root);
    if (!st.isDirectory()) return { ok: false, code: 'LOG_ROOT_MISSING' };
    const realRoot = await fs.promises.realpath(root);
    await fs.promises.readdir(realRoot);
    return { ok: true, realRoot };
  } catch (e) {
    const code = errnoCode(e);
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, code: 'LOG_ACCESS_DENIED' };
    return { ok: false, code: 'LOG_ROOT_MISSING' };
  }
}

export type DiscoveredFile = {
  /** realpath (root 경계 안) */
  realPath: string;
  canonicalPathKey: string;
  itemKey: string;
  format: 'jsonl' | 'json';
};

export type Discovery = {
  files: DiscoveredFile[];
  /** 링크·경계 이탈로 거부한 항목 수 */
  rejected: number;
  /** 깊이 상한 등으로 일부 디렉터리를 건너뜀 */
  limited: boolean;
};

function within(child: string, root: string, platform: NodeJS.Platform): boolean {
  const c = canonicalKey(child, platform);
  const r = canonicalKey(root, platform);
  const sep = platform === 'win32' ? '\\' : '/';
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

/**
 * realRoot/{parser.topDir} 아래를 재귀 탐색해 파서 패턴에 맞는 파일을 canonical 경로 순으로 반환.
 * 심볼릭 링크·junction 은 따라가지 않으며, realpath 가 어휘 경로와 다르거나 root 밖이면 거부한다.
 */
export async function discoverFiles(
  realRoot: string,
  parser: LocalParser,
  platform: NodeJS.Platform,
  limits: ScanLimits = DEFAULT_SCAN_LIMITS,
): Promise<Discovery> {
  const out: DiscoveredFile[] = [];
  let rejected = 0;
  let limited = false;
  const start = path.join(realRoot, parser.topDir);
  const walk = async (dir: string, segments: string[], depth: number): Promise<void> => {
    if (depth > limits.maxDepth) {
      limited = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const segs = [...segments, ent.name];
      let lst: fs.Stats;
      try {
        lst = await fs.promises.lstat(full);
      } catch {
        continue;
      }
      if (ent.isSymbolicLink() || lst.isSymbolicLink()) {
        rejected++; // symlink / junction 은 따라가지 않음
        continue;
      }
      if (lst.isDirectory()) {
        await walk(full, segs, depth + 1);
        continue;
      }
      if (!lst.isFile()) continue;
      const format = parser.matches(segs);
      if (!format) continue; // 틀린 stem / 구조
      let real: string;
      try {
        real = await fs.promises.realpath(full);
      } catch {
        continue;
      }
      // reparse 경로(어휘 경로 ≠ realpath) 또는 root 경계 밖은 거부
      if (canonicalKey(real, platform) !== canonicalKey(full, platform) || !within(real, realRoot, platform)) {
        rejected++;
        continue;
      }
      const key = canonicalKey(real, platform);
      out.push({ realPath: real, canonicalPathKey: key, itemKey: fileItemKey(parser.provider, key), format });
    }
  };
  try {
    const st = await fs.promises.lstat(start);
    if (st.isDirectory() && !st.isSymbolicLink()) await walk(start, [parser.topDir], 1);
    else if (st.isSymbolicLink()) rejected++;
  } catch {
    // topDir 없음 → 빈 목록
  }
  out.sort((a, b) => (a.canonicalPathKey < b.canonicalPathKey ? -1 : a.canonicalPathKey > b.canonicalPathKey ? 1 : 0));
  return { files: out, rejected, limited };
}

// ---------------------------------------------------------------------------
// 파일 핸들 읽기
// ---------------------------------------------------------------------------

export type FileSnapshot = { identity: string | null; size: number; mtimeNs: string; ctimeNs: string };

export function snapshotOf(st: fs.BigIntStats): FileSnapshot {
  const identity = st.ino !== 0n ? `${st.dev.toString()}:${st.ino.toString()}` : null;
  return { identity, size: Number(st.size), mtimeNs: st.mtimeNs.toString(), ctimeNs: st.ctimeNs.toString() };
}

export function sameSnapshot(a: FileSnapshot, b: FileSnapshot): boolean {
  return a.identity === b.identity && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export type OpenedFile = { fh: fs.promises.FileHandle; snap: FileSnapshot };

/** 경로를 다시 lstat 하여 일반 파일인지 확인 후 핸들로 연다. 경로와 핸들이 다른 파일이면 null */
export async function openRegularFile(realPath: string): Promise<OpenedFile | null> {
  const lst = await fs.promises.lstat(realPath, { bigint: true });
  if (!lst.isFile() || lst.isSymbolicLink()) return null;
  const fh = await fs.promises.open(realPath, 'r');
  const st = await fh.stat({ bigint: true });
  if (st.ino !== 0n && lst.ino !== 0n && (st.ino !== lst.ino || st.dev !== lst.dev)) {
    await fh.close();
    return null;
  }
  return { fh, snap: snapshotOf(st) };
}

const CHUNK = 1024 * 1024;

export async function readRange(fh: fs.promises.FileHandle, start: number, end: number): Promise<Buffer> {
  const len = Math.max(0, end - start);
  const buf = Buffer.allocUnsafe(len);
  let off = 0;
  while (off < len) {
    const { bytesRead } = await fh.read(buf, off, Math.min(CHUNK, len - off), start + off);
    if (bytesRead === 0) break;
    off += bytesRead;
  }
  return off === len ? buf : buf.subarray(0, off);
}

/** [0,len) 을 해시하며 첫 줄(첫 LF 이전, maxLine 이내)을 함께 반환 */
export async function hashPrefix(
  fh: fs.promises.FileHandle,
  len: number,
  maxLine = MAX_LINE_BYTES,
): Promise<{ hasher: Hash; head: Buffer | null; bytesRead: number }> {
  const hasher = createHash('sha256');
  const headParts: Buffer[] = [];
  let headDone = false;
  let headLen = 0;
  let pos = 0;
  while (pos < len) {
    const chunk = await readRange(fh, pos, Math.min(len, pos + CHUNK));
    if (chunk.length === 0) break;
    hasher.update(chunk);
    if (!headDone) {
      const lf = chunk.indexOf(0x0a);
      const part = lf === -1 ? chunk : chunk.subarray(0, lf);
      headLen += part.length;
      if (headLen > maxLine) headDone = true;
      else headParts.push(Buffer.from(part));
      if (lf !== -1) headDone = true;
    }
    pos += chunk.length;
  }
  const head = headParts.length > 0 && headLen <= maxLine ? Buffer.concat(headParts) : null;
  return { hasher, head, bytesRead: pos };
}

/** 파일의 첫 줄만 읽는다 (Codex 세션 식별) */
export async function readHeadLine(fh: fs.promises.FileHandle, size: number, maxLine = MAX_LINE_BYTES): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let pos = 0;
  while (pos < size && pos <= maxLine) {
    const chunk = await readRange(fh, pos, Math.min(size, pos + 64 * 1024));
    if (chunk.length === 0) break;
    const lf = chunk.indexOf(0x0a);
    if (lf !== -1) {
      parts.push(chunk.subarray(0, lf));
      return Buffer.concat(parts);
    }
    parts.push(chunk);
    pos += chunk.length;
  }
  return null; // LF 없음 → 헤더 미완성
}

/** 첫 줄 바이트 → JSON (BOM·CRLF 허용). 실패하면 null */
export function parseHeadRecord(head: Buffer | null): unknown | null {
  if (!head) return null;
  let b = head;
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  if (b.length > 0 && b[b.length - 1] === 0x0d) b = b.subarray(0, b.length - 1);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b)) as unknown;
  } catch {
    return null;
  }
}
