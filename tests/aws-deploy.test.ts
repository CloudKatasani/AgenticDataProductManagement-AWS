import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { findConfigProblems } from '@/lib/config/production-guard'

/**
 * The AWS fork's own guarantees. Everything here protects against a failure that would otherwise
 * be silent in a deployed instance — the kind you find out about from someone else.
 */

const GOOD: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  AUTH_SECRET: 'a-real-secret-of-sufficient-length-abc123',
  DATABASE_URL: 'postgresql://adpm:pw@db.example:5432/adpm?schema=public&connection_limit=5',
}

describe('production configuration guard', () => {
  it('passes a correctly configured production instance', () => {
    expect(findConfigProblems(GOOD)).toEqual([])
  })

  it('never fires outside production, so local development is untouched', () => {
    const dev: NodeJS.ProcessEnv = {
      ...GOOD,
      NODE_ENV: 'development',
      AUTH_SECRET: 'adpm-local-development-secret-change-me',
      DATABASE_URL: 'file:./dev.db',
    }
    expect(findConfigProblems(dev)).toEqual([])
    expect(findConfigProblems({ ...dev, NODE_ENV: 'test' })).toEqual([])
  })

  it('stays quiet during `next build`, which also sets NODE_ENV=production', () => {
    // Failing here would break the image build rather than the deployment.
    const problems = findConfigProblems({
      NODE_ENV: 'production',
      NEXT_PHASE: 'phase-production-build',
      DATABASE_URL: 'postgresql://build:build@127.0.0.1:5432/build',
    })
    expect(problems).toEqual([])
  })

  it('refuses the placeholder secret published in this repository', () => {
    // The whole point: anyone who has read the repo could otherwise forge an admin session.
    const problems = findConfigProblems({
      ...GOOD,
      AUTH_SECRET: 'adpm-local-development-secret-change-me',
    })
    expect(problems.map((p) => p.variable)).toEqual(['AUTH_SECRET'])
    expect(problems[0]?.problem).toContain('published in this repository')
    expect(problems[0]?.fix).toContain('openssl rand -base64 32')
  })

  it('refuses a missing or too-short secret', () => {
    expect(findConfigProblems({ ...GOOD, AUTH_SECRET: '' })[0]?.problem).toContain('not set')
    expect(findConfigProblems({ ...GOOD, AUTH_SECRET: 'short' })[0]?.problem).toContain('too short')
  })

  it('refuses SQLite in production, because container storage is ephemeral', () => {
    // Left unchecked this loses every gate decision on the next deployment, silently.
    const problems = findConfigProblems({ ...GOOD, DATABASE_URL: 'file:./dev.db' })
    expect(problems.map((p) => p.variable)).toEqual(['DATABASE_URL'])
    expect(problems[0]?.problem).toContain('ephemeral')
  })

  it('reports every problem at once rather than one per restart', () => {
    const problems = findConfigProblems({ NODE_ENV: 'production' })
    expect(problems.map((p) => p.variable).sort()).toEqual(['AUTH_SECRET', 'DATABASE_URL'])
  })

  it('gives every problem an actionable fix', () => {
    for (const problem of findConfigProblems({ NODE_ENV: 'production', DATABASE_URL: 'file:./x.db' })) {
      expect(problem.fix.length).toBeGreaterThan(20)
    }
  })
})

/**
 * A hosted instance is watched by several people at once and stores nothing on its own disk.
 * These cover the places that difference actually bites.
 */
describe('hosted-instance concerns the local build never has', () => {
  it('claims a run step with a conditional update, so two pollers cannot both dispatch it', () => {
    const source = readFileSync(
      new URL('../src/lib/agents/orchestrator.ts', import.meta.url),
      'utf8',
    )
    // The run console polls every couple of seconds from every open browser. Reading the step,
    // testing its state and then writing would let two of them dispatch the same agent — every
    // proposal produced twice, and billed twice.
    expect(source).toMatch(/updateMany\(\{\s*where:\s*\{\s*id:\s*stepId,\s*state:\s*'PENDING'\s*\}/)
    expect(source).toContain('claimed.count !== 1')
  })

  it('raises the Server Action body limit above the 1 MB default for catalogue uploads', () => {
    const config = readFileSync(new URL('../next.config.ts', import.meta.url), 'utf8')
    // A real Collibra or Alation export clears 1 MB, and the default failure is an opaque request
    // error that never mentions size.
    const declared = /bodySizeLimit:\s*'(\d+)mb'/.exec(config)
    expect(declared).not.toBeNull()
    expect(Number(declared![1])).toBeGreaterThanOrEqual(8)
  })

  it('keeps the artifact mirror optional, because container storage is ephemeral', () => {
    const commit = readFileSync(new URL('../src/lib/artifacts/commit.ts', import.meta.url), 'utf8')
    expect(commit).toContain('ADPM_WORKSPACE_DIR')
    // A mirror that cannot be written must not fail a commit already recorded in the database.
    expect(commit).toContain('mirrorWarning')
  })

  it('emits a standalone server build, so the image carries no toolchain', () => {
    const config = readFileSync(new URL('../next.config.ts', import.meta.url), 'utf8')
    expect(config).toContain("output: 'standalone'")
  })

  it('documents every environment variable the runtime reads', () => {
    const env = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
    for (const variable of [
      'DATABASE_URL',
      'AUTH_SECRET',
      'ADPM_ALLOW_DEV_CONFIG',
      'ADPM_WORKSPACE_DIR',
      'ADPM_SEED_PASSWORD',
      'ANTHROPIC_API_KEY',
    ]) {
      expect(env, `${variable} is undocumented`).toContain(variable)
    }
  })
})
