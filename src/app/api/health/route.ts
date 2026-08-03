import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'

/**
 * Health check for an AWS target group, App Runner health check or ECS container check.
 *
 * It round-trips the database rather than just returning 200, because "the Node process is up"
 * is not the question a load balancer is really asking — an instance that cannot reach RDS
 * should be taken out of service, not left serving errors.
 *
 * Deliberately says nothing about who is signed in, what the workspace is, or which version is
 * deployed: an unauthenticated endpoint should not be a reconnaissance tool.
 */
export const dynamic = 'force-dynamic'

export async function GET() {
  const startedAt = Date.now()
  try {
    await prisma.$queryRaw`SELECT 1`
    return NextResponse.json(
      { status: 'ok', database: 'reachable', latencyMs: Date.now() - startedAt },
      { status: 200, headers: { 'cache-control': 'no-store' } },
    )
  } catch {
    return NextResponse.json(
      { status: 'degraded', database: 'unreachable' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    )
  }
}
