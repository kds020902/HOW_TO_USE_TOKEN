import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// 테스트 전용 설정: `server-only`는 빈 모듈로 매핑한다(SPEC 3절).
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      'server-only': fileURLToPath(new URL('./tests/stubs/server-only.ts', import.meta.url)),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    setupFiles: ['tests/setup.ts'],
    pool: 'forks',
    restoreMocks: true,
  },
});
