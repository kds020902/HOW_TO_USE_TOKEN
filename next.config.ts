import type { NextConfig } from 'next';

// @libsql/client 의 Node 엔트리는 플랫폼별 native(libsql) 바인딩을 동적으로 불러오므로 번들링하지 않고
// Node.js 런타임에서 require 한다 (Vercel 서버 번들 경계 포함).
const nextConfig: NextConfig = {
  serverExternalPackages: ['@libsql/client', 'libsql'],
  poweredByHeader: false,
  // 개발 서버는 127.0.0.1에 바인딩되므로 같은 loopback 호스트의 dev 리소스 요청을 허용한다.
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
};

export default nextConfig;
