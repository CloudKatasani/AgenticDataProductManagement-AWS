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
