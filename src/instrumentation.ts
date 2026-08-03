/**
 * Next.js runs `register()` once when the server starts — not during `next build`, which is the
 * distinction that matters here. `next build` also sets NODE_ENV=production, so putting the
 * configuration guard in a module imported by a route would fail the image build rather than the
 * deployment, which is the opposite of useful.
 */
export async function register() {
  const { assertProductionConfig } = await import('@/lib/config/production-guard')
  assertProductionConfig()
}
