import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Emits .next/standalone: the server plus only the dependencies it actually loads, so the
  // container image does not carry the toolchain or a full node_modules. `pnpm dev` and
  // `pnpm start` are unaffected.
  output: 'standalone',
  serverExternalPackages: ['@prisma/client', 'bcryptjs', 'exceljs', 'docx'],
  experimental: {
    serverActions: {
      /*
       * Catalogue and model exports are uploaded through a Server Action, and Next.js caps those
       * at 1 MB by default. A real Collibra or Alation export clears that easily, and the failure
       * surfaces as an opaque request error rather than anything mentioning size — so the limit is
       * stated here rather than discovered by whoever first attaches a production export.
       *
       * 12 MB is well inside what the instance holds in memory while parsing, and an import is
       * normalised to JSON and stored in the database rather than kept as a file.
       */
      bodySizeLimit: '12mb',
    },
  },
  typedRoutes: false,
  eslint: {
    dirs: ['src', 'tests', 'scripts', 'prisma'],
  },
}

export default nextConfig
