# Deploying ADPM on AWS

A complete runbook: from an empty AWS account to a working, access-controlled instance of Agentic
Data Product Management, and then through upgrades, operations and teardown.

Read §1 before you spend anything. It tells you what this deployment is for and, more importantly,
what it is not safe for.

**Time:** about 60–90 minutes the first time, most of it waiting for RDS.
**Cost:** roughly $35–60/month in eu-west-1 at the defaults (see §12).

---

## Contents

| § | |
|---|---|
| [1](#1-read-this-first) | Read this first — what this is, and is not |
| [2](#2-architecture) | Architecture |
| [3](#3-what-differs-from-the-upstream-repository) | What differs from the upstream repository |
| [4](#4-prerequisites) | Prerequisites |
| [5](#5-decisions-to-make-before-you-start) | Decisions to make before you start |
| [6](#6-build-and-push-the-images) | Build and push the images |
| [7](#7-create-the-stack) | Create the stack |
| [8](#8-create-the-database-schema) | Create the database schema |
| [9](#9-seed-demo-data-optional) | Seed demo data (optional) |
| [10](#10-put-tls-in-front-of-it) | Put TLS in front of it |
| [11](#11-first-sign-in-and-smoke-test) | First sign-in and smoke test |
| [12](#12-cost) | Cost |
| [13](#13-environment-variable-reference) | Environment variable reference |
| [14](#14-enabling-agents) | Enabling agents |
| [15](#15-upgrading-to-a-new-version) | Upgrading to a new version |
| [16](#16-operations) | Operations |
| [17](#17-troubleshooting) | Troubleshooting |
| [18](#18-teardown) | Teardown |
| [19](#19-what-is-verified-and-what-is-not) | What is verified, and what is not |

---

## 1. Read this first

### ADPM has no user management

There is no sign-up, no password reset, no per-user provisioning and no SSO. Accounts come from the
seed script and everyone in the seed list has a known password. That is fine for the tool's purpose
— a governed workspace for a named group — and it is the single most important fact about deploying
it.

**The network is the authentication boundary.** The CloudFormation template therefore:

- refuses `0.0.0.0/0` as the allowed CIDR, by pattern and by intent;
- binds the container to `127.0.0.1` on the instance, so nothing is reachable until you deliberately
  put a TLS proxy in front of it (§10);
- puts RDS in private subnets with a security group that only accepts traffic from the app.

Do not put this on the public internet and rely on the sign-in page. It is a demo and workspace
tool, not a multi-tenant SaaS.

### It refuses to start misconfigured

`src/lib/config/production-guard.ts` runs at boot and stops the process if, in production:

- `AUTH_SECRET` is missing, too short, or still the placeholder published in this repository —
  anyone who has read the repo could otherwise forge an admin session;
- `DATABASE_URL` points at a SQLite file — container storage is ephemeral, so every deployment
  would silently discard every gate decision ever recorded.

Both failures are otherwise silent, which is exactly why they are fatal here. The task will not come
healthy and the reason is in the logs.

### Agents are optional and off by default

With no `ANTHROPIC_API_KEY` the agents run on a deterministic local heuristic instead of a model.
Every one of the twelve lifecycle stages is completable that way — that is a tested invariant, not
an aspiration. Enabling a model is §14.

Whatever the model, no agent can approve a gate, commit an artifact version, publish a product or
satisfy an exit criterion. There is no setting that changes that.

---

## 2. Architecture

```
                    your CIDR only
                          │
                          ▼
          ┌───────────────────────────────┐
          │  TLS proxy  (§10 — you add)   │   ALB + ACM, or Caddy on the instance
          └───────────────┬───────────────┘
                          │  http://127.0.0.1:3000
          ┌───────────────▼───────────────┐
          │  EC2  t3.small  (Amazon Linux)│
          │  └─ docker: adpm  (Next.js)   │   /api/health round-trips the database
          │     ADPM_WORKSPACE_DIR ──────────► /var/lib/adpm/workspace  (EBS)
          └───────────────┬───────────────┘
                          │  postgresql://…:5432
          ┌───────────────▼───────────────┐
          │  RDS PostgreSQL  db.t4g.micro │   private subnets, encrypted, automated backups
          └───────────────────────────────┘

  Secrets Manager ──► AUTH_SECRET, database password   (generated in-stack, never typed)
  ECR             ──► adpm:<tag>  (runtime)  ·  adpm-admin:<tag>  (migrate / seed / monitor)
```

**One instance, on purpose.** ADPM holds no in-memory session state, so it would scale
horizontally — but nothing here needs it, and a single instance keeps the security story simple.
If you do run more than one, read §16's note on the run console first.

**Two images, on purpose.** `pnpm db:seed` opens by deleting every table and `pnpm monitor` invokes
agents. Neither belongs in the container that serves HTTP, so they live in a separate admin image
with no `CMD` — nothing destructive can run by accident.

---

## 3. What differs from the upstream repository

This repository is the upstream application plus the changes hosting actually requires. Everything
else — the twelve-stage lifecycle, the agent registry, the packs, the tests — is upstream, unchanged.

| Change | Why |
|---|---|
| `next.config.ts` → `output: 'standalone'` | The image carries the server and the dependencies it loads, not the toolchain. |
| `next.config.ts` → `serverActions.bodySizeLimit: '12mb'` | Catalogue and model exports are uploaded through a Server Action; the 1 MB default fails a real Collibra export with an opaque error that never mentions size. |
| `src/lib/artifacts/commit.ts` → `ADPM_WORKSPACE_DIR` | The git-friendly artifact mirror is a convenience nothing reads back. Container storage is ephemeral, so it can be switched off or pointed at a volume — and a mirror that cannot be written must never fail a commit already recorded in the database. |
| `src/lib/agents/orchestrator.ts` → conditional-update step claim | The run console polls every couple of seconds from every open browser. A hosted instance is watched by several people at once, and read-then-write would let two of them dispatch the same agent — every proposal produced twice, and billed twice. |
| `prisma/seed.ts` → `ADPM_SEED_PASSWORD` | The seed refuses to run against a production database with the demo password published in this repository. |
| `src/lib/config/production-guard.ts`, `src/instrumentation.ts` | The boot-time refusals described in §1. |
| `src/app/api/health/route.ts` | A health check that round-trips the database, because "the Node process is up" is not what a load balancer is asking. |
| `Dockerfile`, `Dockerfile.admin`, `.dockerignore` | Runtime and administrative images. |
| `infra/adpm-stack.yaml` | The CloudFormation stack. |
| `tests/aws-deploy.test.ts` | Guards for every one of the above. |

To pull upstream changes in later, see §15.

---

## 4. Prerequisites

### Tools

| Tool | Version | Check |
|---|---|---|
| AWS CLI | v2 | `aws --version` |
| Docker | any recent | `docker --version` |
| Session Manager plugin | any | `session-manager-plugin --version` |
| Node.js | ≥ 20.11 | `node -v` (only if building outside Docker) |

Install the Session Manager plugin from
<https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html>.
Without it you cannot reach the instance, because the stack deliberately opens no SSH port.

### AWS permissions

The identity running these steps needs to create: ECR repositories, CloudFormation stacks, EC2
instances and security groups, RDS instances and subnet groups, IAM roles and instance profiles, and
Secrets Manager secrets. In practice that is an administrator or a role scoped to those services.

### Existing AWS resources you must already have

- **A VPC** with at least one subnet for the application and **two subnets in different availability
  zones** for the RDS subnet group. RDS requires two AZs even for a single-AZ instance.
- Confirm what you have:

  ```bash
  aws ec2 describe-vpcs --query 'Vpcs[].{Id:VpcId,Cidr:CidrBlock,Default:IsDefault}' --output table
  aws ec2 describe-subnets --filters Name=vpc-id,Values=vpc-xxxxxxxx \
    --query 'Subnets[].{Id:SubnetId,AZ:AvailabilityZone,Public:MapPublicIpOnLaunch}' --output table
  ```

---

## 5. Decisions to make before you start

| Decision | Default | Notes |
|---|---|---|
| Region | — | Anywhere. Examples below use `eu-west-1`. |
| Allowed CIDR | — | The office or VPN range that may reach the app. **This is the access control.** Find yours with `curl -s https://checkip.amazonaws.com` and use `/32` for a single address. |
| App subnet | — | Public if you want to reach it directly; private if you will front it with an internal ALB. |
| Instance type | `t3.small` | `t3.micro` is too small: the app wants ~1 GB and the OS needs the rest. |
| DB instance class | `db.t4g.micro` | Fine for a demo or a small team. |
| Demo data | yes | The seed creates 9 workspaces and 73 products. On a real workspace, skip it (§9). |
| Agents | off | Model-backed agents need a key and a budget (§14). |

Set these once and reuse them:

```bash
export AWS_REGION=eu-west-1
export STACK=adpm
export ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
export ECR=${ACCOUNT}.dkr.ecr.${AWS_REGION}.amazonaws.com
export TAG=1
```

---

## 6. Build and push the images

### 6.1 Create the ECR repositories

```bash
aws ecr create-repository --repository-name adpm       --region "$AWS_REGION" \
  --image-scanning-configuration scanOnPush=true
aws ecr create-repository --repository-name adpm-admin --region "$AWS_REGION" \
  --image-scanning-configuration scanOnPush=true
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$ECR"
```

### 6.2 Build

> **Build for amd64.** An arm64 image built on an Apple Silicon laptop pushes to ECR happily and
> then fails to start on a `t3` instance, with a message that does not obviously say why. The
> `--platform` flag is not optional on a Mac.

```bash
docker build --platform linux/amd64 -t "$ECR/adpm:$TAG"       -f Dockerfile .
docker build --platform linux/amd64 -t "$ECR/adpm-admin:$TAG" -f Dockerfile.admin .
```

The runtime build runs `next build` inside the image. It takes a few minutes and needs no database:
`DATABASE_URL` is set to a syntactically valid placeholder that is never connected to, and
`NODE_ENV` is deliberately *not* `production` during the build so the boot-time guard does not fail
the image build instead of the deployment.

### 6.3 Push

```bash
docker push "$ECR/adpm:$TAG"
docker push "$ECR/adpm-admin:$TAG"
```

### 6.4 Sanity-check the runtime image locally (optional, recommended)

```bash
docker run --rm -p 3000:3000 \
  -e DATABASE_URL="postgresql://u:p@127.0.0.1:5432/none" \
  -e AUTH_SECRET="$(openssl rand -base64 32)" \
  -e ADPM_WORKSPACE_DIR=off \
  "$ECR/adpm:$TAG"
```

`http://localhost:3000/api/health` should answer `503` with `{"status":"degraded"}` — it cannot
reach that database, which is correct. A `200` here would mean the health check is not really
checking anything. If the container exits immediately, read the log: the config guard prints exactly
which variable is wrong.

---

## 7. Create the stack

```bash
aws cloudformation deploy \
  --region "$AWS_REGION" \
  --stack-name "$STACK" \
  --template-file infra/adpm-stack.yaml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
      VpcId=vpc-xxxxxxxx \
      AppSubnetId=subnet-aaaaaaaa \
      DbSubnetIds=subnet-bbbbbbbb,subnet-cccccccc \
      AllowedCidr=203.0.113.0/24 \
      ImageUri="$ECR/adpm:$TAG" \
      InstanceType=t3.small \
      DbInstanceClass=db.t4g.micro
```

RDS takes 5–10 minutes. Watch it:

```bash
aws cloudformation describe-stack-events --stack-name "$STACK" --region "$AWS_REGION" \
  --query 'StackEvents[0:8].{Time:Timestamp,Status:ResourceStatus,Resource:LogicalResourceId,Reason:ResourceStatusReason}' \
  --output table
```

When it completes, collect the outputs — you need them for the next step:

```bash
aws cloudformation describe-stacks --stack-name "$STACK" --region "$AWS_REGION" \
  --query 'Stacks[0].Outputs' --output table
```

What the stack created:

- **Two Secrets Manager secrets**, generated in-stack, so no secret is ever typed into a console, a
  script or a template.
- **An RDS PostgreSQL instance** in your private subnets, encrypted, with automated backups.
- **An EC2 instance** that installs Docker, reads both secrets, logs into ECR and runs the image
  bound to `127.0.0.1:3000`.
- **An IAM role** that can read only those two secrets and pull from ECR, reachable by SSM Session
  Manager so no SSH key and no inbound port 22 are needed.

---

## 8. Create the database schema

The stack does **not** create tables. Do this before first use, from a host that can reach RDS — the
application instance itself is simplest.

```bash
INSTANCE=$(aws cloudformation describe-stacks --stack-name "$STACK" --region "$AWS_REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='InstanceId'].OutputValue" --output text)
aws ssm start-session --target "$INSTANCE" --region "$AWS_REGION"
```

Then, on the instance:

```bash
sudo -i
REGION=<your-region>
DB_SECRET=<DbSecretArn from the stack outputs>
ECR=<account>.dkr.ecr.<region>.amazonaws.com

DB_PASS=$(aws secretsmanager get-secret-value --secret-id "$DB_SECRET" --region "$REGION" \
  --query SecretString --output text | python3 -c 'import json,sys;print(json.load(sys.stdin)["password"])')
DB_HOST=<DatabaseEndpoint from the stack outputs>
export DATABASE_URL="postgresql://adpm:$DB_PASS@$DB_HOST:5432/adpm?schema=public"

aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$ECR"

docker run --rm -e DATABASE_URL "$ECR/adpm-admin:1" \
  pnpm exec prisma db push --schema prisma/schema.postgres.prisma
```

`db push` creates every table from the schema. It is the right tool here because this deployment
has no migration history to preserve; if you later want versioned migrations, switch to
`prisma migrate deploy` and generate the baseline first.

> **Upgrading rather than installing?** The same command applies the schema of a newer image — and
> it is required whenever an upgrade adds tables. The Agent Run Console, for example, added
> `AgentRun` and `AgentRunStep`; without this step the console fails with
> `Cannot read properties of undefined (reading 'findMany')`. See §15.

Confirm:

```bash
docker run --rm -e DATABASE_URL "$ECR/adpm-admin:1" \
  pnpm exec prisma db execute --schema prisma/schema.postgres.prisma \
  --stdin <<< "select count(*) from \"Stage\";"
```

---

## 9. Seed demo data (optional)

**The seed deletes every table before it writes.** Only run it on an instance whose contents you are
willing to lose.

It also refuses to run against a production database with the demo password published in this
repository, so choose one:

```bash
export ADPM_SEED_PASSWORD="$(openssl rand -base64 18)"
echo "$ADPM_SEED_PASSWORD"   # write this down; it is not stored anywhere

docker run --rm -e DATABASE_URL -e ADPM_SEED_PASSWORD "$ECR/adpm-admin:1" \
  pnpm exec tsx prisma/seed.ts
```

You get 9 industry workspaces, 73 data products, and two products left deliberately mid-lifecycle
so the Lifecycle Studio and the Agent Run Console have something to work on. Agents are enabled only
in the Utility & Energy workspace.

**For a real workspace instead of a demo:** skip the seed, run the schema step from §8 only, and
create your own workspace, roles and users through the Admin tab. Note the honest caveat: there is
still no user management, so the accounts you create are as strong as the network boundary in front
of them.

---

## 10. Put TLS in front of it

The container listens on `127.0.0.1:3000`. Nothing reaches it until you add a proxy. **This is not
optional** — the session cookie *is* the session, and over plain HTTP anyone on the path has it.

### Option A — Application Load Balancer with ACM (recommended)

1. Request or import a certificate in ACM in the same region.
2. Create an internet-facing or internal ALB in your VPC.
3. Target group: `HTTP`, port `3000`, target the instance; health check path `/api/health`,
   healthy threshold 2, interval 30s.
4. Listener: `HTTPS:443` → the target group. Add an `HTTP:80` listener that redirects to HTTPS.
5. ALB security group: inbound `443` from your CIDR only.
6. Amend the instance security group to accept `3000` from the ALB's security group, and change the
   container's port binding from `127.0.0.1:3000:3000` to `3000:3000`.

### Option B — Caddy on the instance

Simpler, no extra AWS resources, automatic certificates — needs a public DNS name pointing at the
instance and port 80/443 open to your CIDR.

```bash
sudo dnf install -y caddy
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
adpm.example.com {
    reverse_proxy 127.0.0.1:3000
}
EOF
sudo systemctl enable --now caddy
```

Either way, set `AUTH_TRUST_HOST=true` (the stack already does) so Auth.js accepts the proxied host.

---

## 11. First sign-in and smoke test

1. Open your HTTPS URL. You should get the sign-in page with the ADPM brand bar.
2. Sign in as `owner@adpm.local` with the password from `ADPM_SEED_PASSWORD`.
3. **Marketplace** — 73 products across 9 industries. Search "arrears".
4. **Lifecycle Studio** — open a product, open a stage, confirm the exit criteria and gate panel
   render.
5. **Agent Run Console** — this is the newest surface and the one most worth checking on a fresh
   deployment:
   - Switch to the **Utility & Energy Workspace** (the only seeded workspace with agents enabled).
   - Pick *DER Enrolment & Performance* (Stage 7) or *Field Work Completion* (Stage 2).
   - Attach a catalogue export if you have one — the panel accepts Collibra, Alation and erwin
     exports, and this is where the 12 MB Server Action limit from §3 matters.
   - Press **Start automated execution**. The run drafts the stage, then stops at
     *Awaiting your review*. Confirm it stops: an automated run that cleared its own gate would be
     a defect, not a feature.
6. **Health** — `curl -s https://your-host/api/health` should return
   `{"status":"ok","database":"reachable",...}`.

---

## 12. Cost

Rough, eu-west-1, on-demand, at the defaults. Check the pricing pages for your region.

| Resource | Spec | ~$/month |
|---|---|---|
| EC2 | t3.small, on-demand, 730h | 17 |
| EBS | 30 GB gp3 | 3 |
| RDS | db.t4g.micro, single-AZ | 13 |
| RDS storage | 20 GB gp3 + backups | 3 |
| Secrets Manager | 2 secrets | 1 |
| ECR | < 1 GB | < 1 |
| ALB (if used) | | 18 |
| **Total** | | **~37 without an ALB, ~55 with one** |

Not included: data transfer, and model spend if you enable agents (§14). The workspace agent budget
is a hard ceiling, not a projection — an agent refuses to run once it is exhausted.

To cut it: stop the EC2 instance when idle (`aws ec2 stop-instances`), and use Caddy rather than an
ALB. RDS still bills while stopped, and stops resume automatically after 7 days.

---

## 13. Environment variable reference

| Variable | Required | Set by | Meaning |
|---|---|---|---|
| `DATABASE_URL` | yes | stack UserData | PostgreSQL connection string. Must **not** be `file:` in production — the guard refuses to start. Include `connection_limit=5` on a `t3.small`. |
| `AUTH_SECRET` | yes | Secrets Manager | Signs the session JWT. ≥ 24 characters, never the repository placeholder. `openssl rand -base64 32`. |
| `AUTH_TRUST_HOST` | yes behind a proxy | stack UserData | Lets Auth.js accept the proxied host. |
| `ADPM_WORKSPACE_DIR` | no | stack UserData | Path for the git-friendly artifact mirror, or `off`. Nothing reads it back; the database is the system of record. |
| `ADPM_SEED_PASSWORD` | seed only | you, at seed time | Demo account password. The seed refuses the published default in production. |
| `ADPM_ALLOW_DEV_CONFIG` | local only | `.env` | Lets `pnpm start` run locally with development config. **Never set it on a deployment.** |
| `ANTHROPIC_API_KEY` | no | Secrets Manager | Without it agents run on the local heuristic and every stage still completes. |
| `ADPM_MONITOR_USER` | monitor only | one-off task | The human the scheduled monitor attributes its agent runs to. An agent never runs unattributed. |
| `PORT`, `HOSTNAME` | no | image | Default `3000` / `0.0.0.0`. |

---

## 14. Enabling agents

Agents are off until a workspace enables them **and** a key is present. Both are deliberate.

1. Store the key:

   ```bash
   aws secretsmanager create-secret --name adpm/anthropic-api-key \
     --secret-string 'sk-ant-…' --region "$AWS_REGION"
   ```

2. Grant the instance role permission to read it — add its ARN to the `read-own-secrets` policy in
   `infra/adpm-stack.yaml` and redeploy the stack.

3. Add the injection to the `docker run` line in the stack's UserData:

   ```bash
   -e ANTHROPIC_API_KEY="$(aws secretsmanager get-secret-value --secret-id adpm/anthropic-api-key \
        --region $REGION --query SecretString --output text)"
   ```

4. In the app: **Admin → agents enabled**, and set the workspace budget. In the **Agents** tab,
   assign a model per autonomy level.

Cost control is the workspace budget: agents refuse to run once spend reaches it. Every invocation
records its model, token counts and estimated cost in the action log, and the log distinguishes the
model that *actually* ran from the one that was configured — so a deployment with no key never
implies a model ran that did not.

**What a model does not change:** no autonomy level, model or setting lets an agent approve a gate,
commit a version, publish a product or satisfy an exit criterion.

---

## 15. Upgrading to a new version

```bash
# 1. Pull upstream into this repository, keeping the AWS delta from §3.
git fetch upstream && git merge upstream/main      # resolve, then run the checks below

# 2. Verify before you build.
pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm build

# 3. Build and push a NEW tag. Never reuse a tag — you lose the ability to roll back.
export TAG=2
docker build --platform linux/amd64 -t "$ECR/adpm:$TAG"       -f Dockerfile .
docker build --platform linux/amd64 -t "$ECR/adpm-admin:$TAG" -f Dockerfile.admin .
docker push "$ECR/adpm:$TAG" && docker push "$ECR/adpm-admin:$TAG"

# 4. Apply schema changes FIRST, from the admin image (§8). Skipping this is the single most
#    common upgrade failure: a new table the running code expects does not exist yet.
docker run --rm -e DATABASE_URL "$ECR/adpm-admin:$TAG" \
  pnpm exec prisma db push --schema prisma/schema.postgres.prisma

# 5. Roll the instance onto the new image.
aws cloudformation deploy --stack-name "$STACK" --template-file infra/adpm-stack.yaml \
  --capabilities CAPABILITY_IAM --region "$AWS_REGION" \
  --parameter-overrides ImageUri="$ECR/adpm:$TAG" …all other parameters unchanged…
```

Changing `ImageUri` replaces the instance, because the image is baked into UserData. That is a
30–60 second outage on a single-instance stack. To avoid it, pull and restart in place instead:

```bash
docker pull "$ECR/adpm:$TAG" && docker rm -f adpm && docker run -d --name adpm … "$ECR/adpm:$TAG"
```

**Rolling back:** redeploy with the previous `ImageUri`. Schema changes do not roll back — `db push`
is forward-only, so a rollback across a schema change needs a database restore from §16.

---

## 16. Operations

### Logs

```bash
aws ssm start-session --target "$INSTANCE" --region "$AWS_REGION"
sudo docker logs -f adpm
sudo cat /var/log/cloud-init-output.log     # why the instance failed to bootstrap
```

For anything beyond a demo, install the CloudWatch agent and ship `docker logs` to a log group;
otherwise your only copy of the logs dies with the instance.

### Backups

RDS automated backups are on. Verify the retention actually matches what you would need:

```bash
aws rds describe-db-instances --region "$AWS_REGION" \
  --query 'DBInstances[?starts_with(DBInstanceIdentifier,`adpm`)].{Id:DBInstanceIdentifier,Retention:BackupRetentionPeriod,Window:PreferredBackupWindow}' \
  --output table
```

Take a manual snapshot before any upgrade that changes the schema:

```bash
aws rds create-db-snapshot --db-instance-identifier <id> \
  --db-snapshot-identifier "adpm-pre-upgrade-$(date +%Y%m%d)" --region "$AWS_REGION"
```

### The audit trail is the point

`AuditEvent`, `AgentAction` and `ArtifactVersion` are append-only and nothing is hard-deleted. The
database is the system of record; the `workspace/` mirror is a convenience nothing reads back. Back
up RDS accordingly, and do not let anyone "clean up" those tables.

### Scheduled monitoring (optional)

The Steward agent can watch published products for freshness, drift and usage decay:

```bash
docker run --rm -e DATABASE_URL -e ADPM_MONITOR_USER=owner@adpm.local \
  "$ECR/adpm-admin:$TAG" pnpm monitor
```

Run it from EventBridge Scheduler against a one-off ECS task. `ADPM_MONITOR_USER` is required
because an agent never runs unattributed.

### If you run more than one instance

ADPM keeps no in-memory session state, so multiple instances work. One thing to know: the Agent Run
Console advances a run from whichever instance serves the poll, and step dispatch is claimed with a
conditional `UPDATE … WHERE state = 'PENDING'`, so exactly one caller can dispatch a given agent
however many instances or browser tabs are watching. That guard is tested
(`tests/aws-deploy.test.ts`).

---

## 17. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Container exits at once; log says *"ADPM refuses to start"* | The boot guard found development config | Read the message — it names the variable and the fix. Usually `AUTH_SECRET` or a `file:` `DATABASE_URL`. |
| `exec format error` in `docker logs` | arm64 image on an amd64 instance | Rebuild with `--platform linux/amd64` (§6.2). |
| Health check returns 503, `"database":"unreachable"` | Security group, or RDS still creating | Check the DB security group accepts 5432 from the app SG; check RDS status is `available`. |
| `Cannot read properties of undefined (reading 'findMany')` | The image expects a table the database does not have | Run the schema step (§8) with the **new** admin image. This is the classic missed upgrade step. |
| Sign-in loops back to the sign-in page | Cookie dropped — no TLS, or `AUTH_TRUST_HOST` unset | Complete §10; confirm `AUTH_TRUST_HOST=true`. |
| Attaching a catalogue export fails with an opaque request error | Export larger than the Server Action body limit | `bodySizeLimit` is 12 MB in `next.config.ts`. Raise it and rebuild, or export a narrower slice. |
| Run console shows "Agents are disabled for this workspace" | Working as designed | Admin → enable agents for that workspace. Every stage is still completable without them. |
| An automated run sits at *Awaiting your review* | Working as designed | Agents draft; humans decide. Disposition the drafts, commit the artifact, then approve the gate. |
| Run reports the budget is exhausted | Workspace agent budget reached | Raise it in Admin. It is a hard ceiling by design. |
| Commit succeeds with a warning about the workspace mirror | The mirror path is not writable | Set `ADPM_WORKSPACE_DIR` to a writable path or `off`. Nothing is lost — the version is in the database. |
| `pnpm db:push` hangs on the instance | Instance cannot reach RDS | Same as the 503 row: security groups and subnets. |
| Stack creation fails on the RDS subnet group | Subnets not in two AZs | RDS needs two AZs even single-AZ. Pass two `DbSubnetIds` in different zones. |

---

## 18. Teardown

```bash
# Snapshot first if you want the data back.
aws rds create-db-snapshot --db-instance-identifier <id> \
  --db-snapshot-identifier adpm-final --region "$AWS_REGION"

aws cloudformation delete-stack --stack-name "$STACK" --region "$AWS_REGION"
aws cloudformation wait stack-delete-complete --stack-name "$STACK" --region "$AWS_REGION"
```

Not removed by the stack delete, so clean these up yourself:

```bash
aws ecr delete-repository --repository-name adpm       --force --region "$AWS_REGION"
aws ecr delete-repository --repository-name adpm-admin --force --region "$AWS_REGION"
```

Secrets Manager keeps deleted secrets for a recovery window (7–30 days) and bills for them. Force
them away with `aws secretsmanager delete-secret --force-delete-without-recovery` if you are sure.
Any ALB, ACM certificate or Caddy DNS record you created in §10 is also yours to remove.

---

## 19. What is verified, and what is not

Being precise about this matters more than sounding finished.

**Verified in CI and locally, on every change:**

- `pnpm typecheck`, `pnpm lint`, the full unit suite and `next build` all pass.
- The end-to-end Playwright suite passes against a real production build, including the Agent Run
  Console halting for review rather than clearing its own gate.
- `tests/aws-deploy.test.ts` covers the production config guard, the step-claim race, the Server
  Action body limit, the optional artifact mirror, the standalone output and the environment
  variable documentation.
- The Postgres schema transform (`pnpm db:pg:prepare`) produces a schema Prisma validates, including
  the `AgentRun` and `AgentRunStep` tables.

**Not verified:**

- **`infra/adpm-stack.yaml` has never been deployed.** It is written from the AWS resource
  documentation, not from a successful stack creation. Validate it and review the security group
  rules against your own standards before you run it — and expect to fix something.
- **The container images have not been built or run**, because the environment this was prepared in
  has no Docker daemon. The Dockerfiles are written against the standalone build layout that
  `next build` actually produced here, but the image itself is unexercised.
- **No RDS PostgreSQL instance has been exercised.** Every test above ran against SQLite. The schema
  validates for PostgreSQL; it has not been pushed to a live one.
- The Collibra, Alation and erwin import mappings are written from documented export shapes and have
  not been run against a live instance of any of those tools.

Treat the first successful deployment as the real test, and read §17 when — not if — something in
the list above bites.
