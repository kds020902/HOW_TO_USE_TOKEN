import type { NextConfig } from 'next';

// better-sqlite3는 native addon이므로 번들링하지 않고 Node.js 런타임에서 require 한다.
const nextConfig: NextConfig = {
  serverExternalPackages: ['better-sqlite3'],
  poweredByHeader: false,
  // 개발 서버는 127.0.0.1에 바인딩되므로 같은 loopback 호스트의 dev 리소스 요청을 허용한다.
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
};

export default nextConfig;
