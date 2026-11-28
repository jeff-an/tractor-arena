# Tractor Arena

Pulumi provisions the launch infrastructure for `tractorarena.ai`. An Application Load Balancer is the public entry point, and the EC2 host serves a placeholder and `/healthz`. AWS Systems Manager provides administrative access. The host accepts web traffic from the load balancer's security group.

## Deploy the infrastructure

Install Node.js 22 or later and the Pulumi CLI. Put your AWS and Pulumi credentials in `~/.config/tractor-arena/.env` and set its file mode to `600`. The entries are listed in `.env.example`. Set `TRACTOR_ARENA_ENV_FILE` to use a different file outside the checkout.

```sh
npm --prefix infra ci
npm --prefix infra run check
./scripts/pulumi preview --stack jeff-an/tractor-arena/production
./scripts/pulumi up --stack jeff-an/tractor-arena/production
```

The stack pins the public Amazon Linux AMI and the Caddy image digest. Changing the AMI or bootstrap replaces the host. The public load balancer stays in place when the host is replaced, and Pulumi protects it against accidental deletion.

For a new domain, set `tractor-arena:enableHttps` to `false` before the first update so the stack can output the certificate validation record.

## Connect the domain and enable HTTPS

1. Read the ACM validation record from `certificateValidationRecords` in the stack outputs and add it as a CNAME in the Vercel DNS zone. Use the relative record name in Vercel. If the apex has CAA restrictions, add a CAA record for `0 issue "amazon.com"`.
2. Enable the HTTPS listener once the DNS validation records are visible. ACM validates the certificate and renews it while the CNAME remains in DNS.
3. After verifying HTTPS at the load balancer, point the apex Vercel `ALIAS` at the `loadBalancerHostname` output. Keep the ACM validation CNAME in place.

```sh
./scripts/pulumi stack output --stack jeff-an/tractor-arena/production
./scripts/pulumi config set tractor-arena:enableHttps true --stack jeff-an/tractor-arena/production
./scripts/pulumi up --stack jeff-an/tractor-arena/production
```

Before updating the apex, verify the certificate and origin using the ALB hostname from Pulumi.

```sh
alb=$(./scripts/pulumi stack output loadBalancerHostname --stack jeff-an/tractor-arena/production)
curl --fail --show-error --connect-to "tractorarena.ai:443:$alb:443" https://tractorarena.ai/healthz
```

When the arena moves to ECS, attach a new `ip` target group to this load balancer and shift traffic after the tasks pass readiness checks. The public hostname and certificate stay the same.

Use immutable image digests for ECS releases. A rolling deployment starts healthy tasks before draining the old tasks. Both versions must handle the same persisted match state during the overlap and rollback. Publish compatible database migrations first, keep each match's ruleset available through completion, and let runners retry interrupted long polls or submissions using their existing match and action IDs.

## Database

The launch database is single-AZ RDS PostgreSQL in private subnets. It accepts port 5432 only from the arena host's security group and requires TLS 1.2 or later. Use the RDS CA bundle and `sslmode=verify-full`. Administrators can connect through a Systems Manager port-forwarding session on the arena host.

Run [`infra/database.sql`](infra/database.sql) as `arena_admin` in `tractor_arena` after provisioning a fresh database. Use `SET ROLE arena_owner` before applying migrations in the `arena` schema so the resulting tables and sequences receive the runtime grants. Keep migration bookkeeping in a separate schema if it should be writable only by the deployment identity.

The service connects as `arena_app`. The login has CRUD access to tables and usage of sequences in `arena`. A separate no-login role owns the schema and its objects. The RDS-managed admin secret is for administrative work. The separate runtime credential is stored at the `databaseAppSecretArn` stack output as a JSON object with `username` and `password`. On a fresh deployment, initialize it with a generated password and set the same password using `\password arena_app` in an admin `psql` session. Keep the secret value in Secrets Manager. Give the application deployment identity `secretsmanager:GetSecretValue` for that exact ARN when the service is deployed. The current placeholder host needs no database credentials.

### Database operations

- **Queries** — Use **CloudWatch → Database Insights → Top SQL** to see which statements contribute most to DB load. Standard mode keeps seven days of performance history. For a database-side view, query `arena_diagnostics.pg_stat_statements` as an administrator and sort by `total_exec_time` or `mean_exec_time`. The diagnostics schema is administrator-only.
- **Locks** — PostgreSQL checks for deadlocks after one second of waiting and cancels one transaction if it finds a cycle. CloudWatch retains PostgreSQL logs for 14 days, including lock waits over one second and statements that take at least one second. The `Deadlocks` alarm matches PostgreSQL deadlock errors. Use bound parameters and avoid putting sensitive values in SQL text. Bind parameter logging is disabled.
- **Storage** — gp3 starts at 20 GiB and autoscales up to 100 GiB. A CloudWatch alarm flags less than 5 GiB of free space for ten minutes. Both database alarms report in CloudWatch only.
- **Maintenance** — Automated backups run daily from 10:00 to 10:30 UTC with seven days of retention. Automatic PostgreSQL 17 minor upgrades use Tuesday 11:00–11:30 UTC. Single-AZ maintenance can interrupt connections while RDS reboots. If the arena needs short upgrade interruptions, AWS documents typically 35 seconds for rolling minor upgrades on an RDS Multi-AZ DB cluster and says RDS Proxy can reduce that further. [Multi-AZ DB cluster upgrades](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/multi-az-db-clusters-upgrading.html)

## Redis

Redis runs beside the arena on the `t4g.small` EC2 host. The service is reachable as `redis:6379` from containers attached to the internal `tractor-arena-private` Docker network. The `arena` Redis user has access to `arena:*` keys and channels. The app deployment can read the root-only credential from `/var/lib/tractor-arena-redis/password` on the EC2 host and pass it to the container at runtime.

Redis flushes its append-only journal on every write and returns an error when it reaches its 128 MiB data limit. A separate, encrypted 5 GiB gp3 volume stores the journal and credential and is protected from accidental Pulumi deletion. To replace the host, stop Redis before detaching the volume. The replacement must be in the same Availability Zone to reuse that volume. Systems Manager mounts it and enables the Redis systemd service.

Keep the app's Redis endpoint configurable. For a managed cutover, pause match writes, replay outstanding journal entries into Postgres, initialize the new Redis instance from committed match state, and switch the app endpoint.
