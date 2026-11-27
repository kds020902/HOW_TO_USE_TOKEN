import 'server-only';

import path from 'node:path';
import { z } from 'zod';
import { USD_LIMIT_PATTERN } from '@/domain/money';
import { PERIODS, PROVIDERS, SOURCE_FILTERS } from '@/domain/types';
import type { Period, SourceFilter } from '@/domain/types';
import { usdLimitToMicros, type ValidatedQuotaPatch, type ValidatedSettingsPatch } from './db/repository';
import { AppError } from './errors';

// API · 서버 페이지가 공유하는 Zod strict 입력 스키마 (SPEC 2.6)

export const usageQuerySchema = z.strictObject({
  period: z.enum(PERIODS).default('today'),
  source: z.enum(SOURCE_FILTERS).default('all'),
});

export const providerQuerySchema = z.strictObject({
  period: z.enum(PERIODS).default('today'),
  source: z.enum(SOURCE_FILTERS).default('all'),
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .default(20),
  cursor: z.string().min(1).max(512).optional(),
});

export function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new AppError('INVALID_INPUT');
  return r.data;
}

/** 서버 페이지용: 잘못된 필터는 기본값으로 정규화 (API 는 400) */
export function normalizePageFilter(sp: Record<string, string | string[] | undefined>): {
  period: Period;
  source: SourceFilter;
} {
  const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);
  const period = one(sp.period);
  const source = one(sp.source);
  return {
    period: (PERIODS as readonly string[]).includes(period ?? '') ? (period as Period) : 'today',
    source: (SOURCE_FILTERS as readonly string[]).includes(source ?? '') ? (source as SourceFilter) : 'all',
  };
}

// --- settings PATCH -------------------------------------------------------

/** 로컬 root: OS 절대경로만. UNC·장치 경로·상대경로·NUL·환경변수 표현·~ 거부 */
export function isAcceptableRootPath(p: string, platform: NodeJS.Platform): boolean {
  if (p.length === 0 || p.length > 1024) return false;
  if (/[\u0000-\u001f]/.test(p)) return false;
  if (/%[^%]*%|\$\{?[A-Za-z_]|^~/.test(p)) return false;
  if (platform === 'win32') {
    if (p.startsWith('\\\\') || p.startsWith('//')) return false; // UNC, \\?\, \\.\
    if (!/^[A-Za-z]:[\\/]/.test(p)) return false;
    if (/[<>"|?*]/.test(p.slice(2))) return false;
    return path.win32.isAbsolute(p);
  }
  return p.startsWith('/') && !p.startsWith('//') && path.posix.isAbsolute(p);
}

const quotaPatchSchema = z.strictObject({
  provider: z.enum(PROVIDERS),
  sourceScope: z.enum(['all', 'official_api', 'local_cli']),
  period: z.enum(['day', 'week', 'month']),
  metric: z.enum(['tokens', 'usd']),
  limit: z.union([z.number(), z.string(), z.null()]),
});

const rootValue = z.union([z.string(), z.null()]).optional();

export const settingsPatchSchema = z.strictObject({
  demoEnabled: z.boolean().optional(),
  localRoots: z.strictObject({ gemini: rootValue, claude: rootValue, gpt: rootValue }).optional(),
  quotas: z.array(quotaPatchSchema).max(64).optional(),
});

/** 스키마 + 의미 검증을 통과한 patch 를 저장 가능한 형태로 변환 */
export function validateSettingsPatch(body: unknown, platform: NodeJS.Platform): ValidatedSettingsPatch {
  const raw = parseOrThrow(settingsPatchSchema, body);
  const out: ValidatedSettingsPatch = {};
  let changes = 0;

  if (raw.demoEnabled !== undefined) {
    out.demoEnabled = raw.demoEnabled;
    changes++;
  }

  if (raw.localRoots) {
    const roots: ValidatedSettingsPatch['localRoots'] = {};
    for (const provider of PROVIDERS) {
      const v = raw.localRoots[provider];
      if (v === undefined) continue;
      if (v !== null && !isAcceptableRootPath(v, platform)) throw new AppError('INVALID_INPUT');
      roots[provider] = v;
      changes++;
    }
    out.localRoots = roots;
  }

  if (raw.quotas) {
    const seen = new Set<string>();
    const quotas: ValidatedQuotaPatch[] = [];
    for (const q of raw.quotas) {
      const key = `${q.provider}|${q.sourceScope}|${q.period}|${q.metric}`;
      if (seen.has(key)) throw new AppError('INVALID_INPUT'); // 중복 키
      seen.add(key);
      let limitValue: number | null = null;
      if (q.metric === 'usd') {
        // USD 목표는 official_api 범위·비용 지원 제공사(Gemini 제외)만
        if (q.sourceScope !== 'official_api' || q.provider === 'gemini') throw new AppError('INVALID_INPUT');
        if (q.limit !== null) {
          if (typeof q.limit !== 'string' || !USD_LIMIT_PATTERN.test(q.limit)) throw new AppError('INVALID_INPUT');
          try {
            limitValue = usdLimitToMicros(q.limit);
          } catch {
            throw new AppError('INVALID_INPUT');
          }
        }
      } else if (q.limit !== null) {
        if (typeof q.limit !== 'number' || !Number.isSafeInteger(q.limit) || q.limit < 1)
          throw new AppError('INVALID_INPUT');
        limitValue = q.limit;
      }
      quotas.push({ provider: q.provider, sourceScope: q.sourceScope, period: q.period, metric: q.metric, limitValue });
      changes++;
    }
    out.quotas = quotas;
  }

  if (changes === 0) throw new AppError('INVALID_INPUT'); // 빈 patch
  return out;
}

// --- sync / test ----------------------------------------------------------

export const syncBodySchema = z.strictObject({
  provider: z.enum(PROVIDERS).optional(),
  source: z.enum(['official_api', 'local_cli']).optional(),
});

export const testBodySchema = z.strictObject({
  provider: z.enum(PROVIDERS),
  source: z.enum(['official_api', 'local_cli']),
});
