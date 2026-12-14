# Monitoring and database backups

## Enable metrics

Set these values in the repository-root `.env`:

```dotenv
METRICS_ENABLED=true
METRICS_TOKEN=replace-with-at-least-32-random-bytes
GRAFANA_ADMIN_PASSWORD=replace-with-a-long-random-password
```

Generate a token with `openssl rand -hex 32`. Copy the same token into `deploy/monitoring/metrics-token` (without quotes or a newline) and restrict the file:

```sh
sed -n 's/^METRICS_TOKEN=//p' .env > deploy/monitoring/metrics-token
chmod 600 deploy/monitoring/metrics-token
```

The backend exposes a bearer-token-protected Prometheus endpoint. The token must contain at least 32 bytes and is never committed; the actual `deploy/monitoring/metrics-token` file is git-ignored. Metrics include backend availability, WebSocket connections, signaling rooms/clients, SSE subscribers, HTTP request counts, configured database/Redis connections, process uptime and resident memory. Metrics are disabled by default.

After the base Docker deployment is available, start the monitoring overlay from the repository root:

```sh
docker compose --env-file .env -f deploy/docker-compose.yml -f deploy/docker-compose.monitoring.yml --profile monitoring up -d
```

Prometheus is bound to localhost port 9090 and Grafana to localhost port 3000. Use an SSH tunnel or a private VPN to access them; do not expose these ports publicly. Grafana provisions a Prometheus datasource and a basic GameLink dashboard.

## PostgreSQL backup and restore

Create a compressed custom-format backup:

```sh
sh deploy/scripts/backup-postgres.sh
```

Backups are stored in `backups/`, with restrictive permissions and a default 14-day local retention policy. Copy them off-host to encrypted object storage or another failure domain. Local disk retention is not a disaster-recovery strategy.

Restore is destructive and requires an explicit confirmation:

```sh
CONFIRM_RESTORE=YES sh deploy/scripts/restore-postgres.sh backups/gamelink-YYYYMMDDTHHMMSSZ.dump
```

Test restore regularly in a separate environment. For production, schedule backups with cron/systemd or your orchestration platform and alert on backup failures and age. The scripts do not configure off-site storage, encryption-at-rest or a backup schedule automatically.
