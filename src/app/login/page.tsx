import { LoginForm } from '@/components/LoginForm';
import { loginPageMode } from '@/server/auth/page';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Cloud: 미인증 상태에서 열림 (이미 로그인됐으면 /). Local: / 로 이동 */
export default async function LoginPage() {
  await loginPageMode();
  return <LoginForm />;
}
