import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Emits .next/standalone: the server plus only the dependencies it actually loads, so the
  // container image does not carry the toolchain or a full node_modules. `pnpm dev` and
  // `pnpm start` are unaffected.
  output: 'standalone',
  serverExternalPackages: ['@prisma/client', 'bcryptjs', 'exceljs', 'docx'],
  typedRoutes: false,
  eslint: {
    dirs: ['src', 'tests', 'scripts', 'prisma'],
  },
}

export default nextConfig
