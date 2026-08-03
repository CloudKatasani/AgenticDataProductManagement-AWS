# Deploying ADPM on AWS

This is the AWS fork of [CloudKatasani/AgenticDataProductManagement](https://github.com/CloudKatasani/AgenticDataProductManagement).
The application is identical; what differs is that the things the upstream repo *documented* as
needing to change before hosting have been **done here**.

If you want to run it on a laptop, [RUNNING.md](../RUNNING.md) still works unchanged.

---

## 1. Read this first: what this deployment is, and is not

**It is** a private, access-controlled demo, sandbox or workshop environment.

**It is not** an internet-facing production system, and the reason is not configuration — it is a
missing feature. **ADPM has no user management.** There is no signup, no invitation, no password
change, no password reset, no deactivation. Every account comes from the seed. That is a
deliberate limitation of the upstream product, not something this fork can configure away.

So on AWS, **the network is your authentication boundary** and ADPM's own login is a second factor
at best. The CloudFormation template requires you to name a CIDR and refuses `0.0.0.0/0` by
pattern. Take that seriously; it is doing real work.

Everything else on this page is ordinary deployment mechanics.

### What was changed from upstream

| Change | Why |
|---|---|
| `output: 'standalone'` in `next.config.ts` | Container image carries the server, not the toolchain |
| `Dockerfile`, `Dockerfile.admin`, `.dockerignore` | Buildable image; destructive jobs kept out of the web container |
| `GET /api/health` | Target groups and App Runner need one. Round-trips the database, so an instance that cannot reach RDS is taken out of service rather than left serving errors |
| `src/instrumentation.ts` + `src/lib/config/production-guard.ts` | Refuses to boot in production with the placeholder `AUTH_SECRET` or a SQLite `DATABASE_URL` |
| `ADPM_WORKSPACE_DIR` in `commit.ts` | The git mirror is configurable and no longer fails a commit that already succeeded |
| `ADPM_SEED_PASSWORD` in `prisma/seed.ts` | Seeding a hosted instance without the demo password published in the repo |
| `infra/adpm-stack.yaml` | One CloudFormation stack for the recommended architecture |

**Verified locally**: typecheck, lint, 116 tests, production build, the standalone server running as
the container runs it, the health endpoint returning 200 with a live database and 503 without, and
the config guard refusing to start a misconfigured production instance.

**Not verified**: the Docker build, the CloudFormation stack, and anything else that needs a Docker
daemon or an AWS account. Neither was available where this was prepared. Treat §3 onward as
carefully written but untested, and expect to fix something on the first run.

---

## 2. Prerequisites

| Tool | Check |
|---|---|
| AWS account, permission for VPC/EC2/RDS/Secrets Manager/ECR | `aws sts get-caller-identity` |
| AWS CLI v2 | `aws --version` |
| Docker (amd64, or use `--platform`) | `docker --version` |
| Node 20.11+, pnpm 10+ | `node -v && pnpm -v` |

**Do this first, on your laptop.** The Postgres path is the most likely thing to bite you, and
proving it costs nothing:

```bash
pnpm install
docker compose up -d                                  # local Postgres on 127.0.0.1:5432
export DATABASE_URL="postgresql://adpm:adpm-local-development@127.0.0.1:5432/adpm?schema=public"
pnpm db:seed:pg
pnpm dev
```

Then prove the image:

```bash
docker build --platform linux/amd64 -t adpm:local .
docker run --rm -p 3000:3000 \
  -e DATABASE_URL="postgresql://adpm:adpm-local-development@host.docker.internal:5432/adpm?schema=public" \
  -e AUTH_SECRET="$(openssl rand -base64 32)" \
  -e AUTH_TRUST_HOST=true \
  adpm:local
curl localhost:3000/api/health     # {"status":"ok","database":"reachable",...}
```

If either fails, stop and fix it here, where the feedback loop is seconds.

---

## 3. Push the images

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REGION=eu-west-1
aws ecr create-repository --repository-name adpm --region $REGION
aws ecr create-repository --repository-name adpm-admin --region $REGION
aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin $ACCOUNT.dkr.ecr.$REGION.amazonaws.com

docker build --platform linux/amd64 -t $ACCOUNT.dkr.ecr.$REGION.amazonaws.com/adpm:1 .
docker push $ACCOUNT.dkr.ecr.$REGION.amazonaws.com/adpm:1

docker build --platform linux/amd64 -f Dockerfile.admin -t $ACCOUNT.dkr.ecr.$REGION.amazonaws.com/adpm-admin:1 .
docker push $ACCOUNT.dkr.ecr.$REGION.amazonaws.com/adpm-admin:1
```

Two images on purpose. `pnpm db:seed` opens by deleting every table; nothing that destructive
belongs in the container serving HTTP.

---

## 4. Create the stack

```bash
aws cloudformation deploy \
  --template-file infra/adpm-stack.yaml \
  --stack-name adpm \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
      VpcId=vpc-xxxx \
      AppSubnetId=subnet-public-xxxx \
      DbSubnetIds=subnet-priv-a,subnet-priv-b \
      AllowedCidr=203.0.113.0/24 \
      ImageUri=$ACCOUNT.dkr.ecr.$REGION.amazonaws.com/adpm:1
```

It creates: two Secrets Manager secrets (generated in-stack, so nothing is typed anywhere), an
RDS PostgreSQL 16 instance reachable only from the app's security group, an EC2 instance with an
SSM-enabled role and no SSH ingress, and a `docker run` in user data bound to `127.0.0.1:3000`.

**The stack does not seed the database.** That is deliberate — a stack update should never be able
to wipe your data. Do it once, explicitly:

```bash
DB_PASS=$(aws secretsmanager get-secret-value --secret-id adpm/db-password \
  --query SecretString --output text | python3 -c 'import json,sys;print(json.load(sys.stdin)["password"])')
DB_HOST=$(aws cloudformation describe-stacks --stack-name adpm \
  --query 'Stacks[0].Outputs[?OutputKey==`DatabaseEndpoint`].OutputValue' --output text)
URL="postgresql://adpm:$DB_PASS@$DB_HOST:5432/adpm?schema=public"

# From a host inside the VPC — the instance itself via SSM is simplest.
docker run --rm -e DATABASE_URL="$URL" $ACCOUNT.dkr.ecr.$REGION.amazonaws.com/adpm-admin:1 \
  pnpm exec prisma db push --schema prisma/schema.postgres.prisma --skip-generate

# Demo data. Only on a demo instance — the seed deletes every table first.
docker run --rm -e DATABASE_URL="$URL" -e ADPM_SEED_PASSWORD="$(openssl rand -base64 18)" \
  $ACCOUNT.dkr.ecr.$REGION.amazonaws.com/adpm-admin:1 pnpm exec tsx prisma/seed.ts
```

Note the `ADPM_SEED_PASSWORD`. Without it the seed refuses to run with `NODE_ENV=production`,
because the default password is published in this repository.

---

## 5. Put TLS in front of it

The app is bound to loopback, so nothing reaches it yet. That is intentional.

Auth.js sets a session cookie. Over plain HTTP that cookie **is** the session, readable by anyone
on the path. So:

- **Best** — no public exposure at all. Reach it over a VPN or AWS Client VPN.
- **Good** — an ALB with an HTTPS listener, an ACM certificate, the security group restricted to
  your CIDR, and **Cognito or OIDC authentication on the listener** so ADPM's own login is never
  the only gate. This is the closest thing to a real answer for the missing user management.
- **Minimum, short-lived client demo** — Caddy or nginx on the instance terminating TLS with a real
  certificate, security group restricted to the client's egress IPs, and the demo passwords
  changed afterwards.

Then, before anyone else touches it: confirm `AUTH_SECRET` came from Secrets Manager (the app
refuses to start otherwise), and decide whether the nine demo workspaces should exist at all.

---

## 6. Environment variables

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | RDS connection string. Add `connection_limit=5` — Prisma pools per instance and a `db.t4g.micro` has a modest cap. |
| `AUTH_SECRET` | yes | From Secrets Manager. **Stable across deployments** — changing it signs everyone out. |
| `AUTH_TRUST_HOST` | yes | `true`, behind a proxy or load balancer. |
| `PORT` | no | Defaults to 3000; App Runner and ECS inject their own and the server honours it. |
| `ADPM_WORKSPACE_DIR` | recommended | A mounted path, or `off`. Defaults to `off` in the image. |
| `ADPM_ALLOW_DEV_CONFIG` | **no** | Local escape hatch only. Never set it on a deployment — it disables the config guard. |
| `ANTHROPIC_API_KEY` | no | Only if agents should use a real model. From Secrets Manager, never the Admin field — that writes to a container-local file that vanishes on redeploy. |
| `ADPM_SEED_PASSWORD` | seed job | Demo account password. Required when seeding with `NODE_ENV=production`. |
| `ADPM_MONITOR_USER` | monitor job | Email of the human accountable for scheduled agent runs. |

---

## 7. Operations

**Scheduled monitoring.** `pnpm monitor` is a script, not a service. Run it as an EventBridge
Scheduler rule targeting a one-off ECS task using the admin image, or a cron entry on the instance.
It refuses to start without `ADPM_MONITOR_USER`.

**Backups.** RDS automated backups, 7 days by default in the template. The database is the system
of record; the workspace mirror needs no backup.

**Logs.** Send container logs to CloudWatch. ADPM writes its own audit trail — every gate decision,
artifact version and agent action — to the database, so CloudWatch is for process health, not
governance evidence.

**Updating.** Build and push a new tag, then on the instance `docker pull && docker rm -f adpm` and
re-run. If the Prisma schema changed, run `prisma db push` from the admin image **before** the new
image serves traffic.

---

## 8. Troubleshooting

| Symptom | Cause |
|---|---|
| Container exits at start with "refuses to start" | The config guard is working. Read the message: `AUTH_SECRET` is the placeholder or unset, or `DATABASE_URL` is SQLite. |
| Container starts then stops, no clear error | Architecture mismatch — an arm64 image on x86. Rebuild with `--platform linux/amd64`. |
| `/api/health` returns 503 | The app is up but cannot reach RDS. Check the DB security group accepts 5432 from the app security group. |
| `no pg_hba.conf entry` | Add `sslmode=require` to `DATABASE_URL` if your parameter group enforces TLS. |
| `too many connections` under light load | Add `connection_limit=5` to `DATABASE_URL` and cap instance count. |
| Everyone signed out after a deploy | `AUTH_SECRET` changed. Pin it to the Secrets Manager version. |
| Every artifact commit reports a warning about the mirror | `ADPM_WORKSPACE_DIR` points somewhere unwritable. The commit **did** succeed — the warning says so. Set it to `off`. |
| Seed refuses to run | You set `NODE_ENV=production` without `ADPM_SEED_PASSWORD`. That is deliberate. |

---

## 9. Staying in sync with upstream

This fork tracks [CloudKatasani/AgenticDataProductManagement](https://github.com/CloudKatasani/AgenticDataProductManagement).
The AWS changes are additive and confined to a small set of files, so merging upstream should be
routine:

```bash
git remote add upstream https://github.com/CloudKatasani/AgenticDataProductManagement.git
git fetch upstream && git merge upstream/main
```

Expect conflicts only in `next.config.ts`, `prisma/seed.ts`, `src/lib/artifacts/commit.ts`,
`src/app/(app)/products/actions.ts` and `.env.example`. Everything else here is a new file.
