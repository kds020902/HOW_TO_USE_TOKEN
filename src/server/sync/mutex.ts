import 'server-only';

// sync · probe · 설정 쓰기가 공유하는 프로세스 수준 mutex (SPEC 2.4). 대기하지 않고 즉시 실패한다.

type MutexState = { held: boolean };

const state: MutexState = ((globalThis as { __aiUsageDashboardMutex?: MutexState }).__aiUsageDashboardMutex ??= {
  held: false,
});

/** 획득에 성공하면 release 함수, 이미 점유 중이면 null */
export function tryAcquire(): (() => void) | null {
  if (state.held) return null;
  state.held = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.held = false;
  };
}

export function isHeld(): boolean {
  return state.held;
}
