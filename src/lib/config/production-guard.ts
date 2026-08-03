/**
 * Refuse to start a production instance with development defaults still in place.
 *
 * This exists because the failure it prevents is silent. `AUTH_SECRET` signs the session JWT; if
 * a deployment keeps the placeholder from `.env.example` — which is published in this repository
 * — anyone who has read the repo can forge a session as any user, including the admin. Nothing
 * about the running app looks wrong, so nobody finds out.
 *
 * A hard failure at boot is the honest behaviour: on AWS the task simply will not come healthy,
 * and the reason is in the logs. Checked in production only, so local development is untouched.
 */

const PLACEHOLDER_SECRET = 'adpm-local-development-secret-change-me'
const MIN_SECRET_LENGTH = 24

export interface ConfigProblem {
  variable: string
  problem: string
  fix: string
}

/** Pure, so it can be tested without manipulating the real environment. */
export function findConfigProblems(env: NodeJS.ProcessEnv): ConfigProblem[] {
  if (env.NODE_ENV !== 'production') return []
  // `next build` also runs with NODE_ENV=production. Failing there would break the image build
  // instead of the deployment, so the guard is a runtime check only.
  if (env.NEXT_PHASE === 'phase-production-build') return []
  // `pnpm start` on a laptop is also NODE_ENV=production and is a perfectly legitimate way to run
  // a local production build. The escape hatch is explicit and set in .env.example, so a local
  // run just works while a deployment — which gets its environment from Secrets Manager, not a
  // committed .env — has to opt in deliberately to bypass the check.
  if (env.ADPM_ALLOW_DEV_CONFIG === 'true') return []
  const problems: ConfigProblem[] = []

  const secret = env.AUTH_SECRET ?? ''
  if (!secret) {
    problems.push({
      variable: 'AUTH_SECRET',
      problem: 'is not set, so sessions cannot be signed.',
      fix: 'Inject it from AWS Secrets Manager. Generate one with: openssl rand -base64 32',
    })
  } else if (secret === PLACEHOLDER_SECRET) {
    problems.push({
      variable: 'AUTH_SECRET',
      problem:
        'is still the placeholder published in this repository, so anyone who has read the repo can forge a session as any user.',
      fix: 'Inject a real value from AWS Secrets Manager. Generate one with: openssl rand -base64 32',
    })
  } else if (secret.length < MIN_SECRET_LENGTH) {
    problems.push({
      variable: 'AUTH_SECRET',
      problem: `is only ${secret.length} characters, which is too short to sign sessions safely.`,
      fix: `Use at least ${MIN_SECRET_LENGTH} characters: openssl rand -base64 32`,
    })
  }

  const url = env.DATABASE_URL ?? ''
  if (!url) {
    problems.push({
      variable: 'DATABASE_URL',
      problem: 'is not set.',
      fix: 'Point it at your RDS instance, injected from AWS Secrets Manager.',
    })
  } else if (url.startsWith('file:')) {
    problems.push({
      variable: 'DATABASE_URL',
      problem:
        'points at a SQLite file. Container storage on ECS, Fargate and App Runner is ephemeral, so every deployment would silently discard all data.',
      fix: 'Use the RDS PostgreSQL connection string, e.g. postgresql://user:pass@host:5432/adpm?schema=public&connection_limit=5',
    })
  }

  return problems
}

export function assertProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  const problems = findConfigProblems(env)
  if (problems.length === 0) return

  const detail = problems.map((p) => `  • ${p.variable} ${p.problem}\n    Fix: ${p.fix}`).join('\n')
  throw new Error(
    `ADPM refuses to start: this deployment still has development configuration.\n${detail}\n` +
      'See docs/AWS-DEPLOY.md.\n' +
      'If this is a local production build rather than a deployment, set ADPM_ALLOW_DEV_CONFIG=true.',
  )
}
