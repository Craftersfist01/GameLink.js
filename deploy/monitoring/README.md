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

Test restore regularly in a separate environment. For production, schedule backups with cron/systemd or your orchestration platform and alert on backup failures and age.

To restore an encrypted off-site artifact, place the matching age identity on the restore host (not on the backup host), then run:

```sh
CONFIRM_RESTORE=YES AGE_IDENTITY_FILE=/secure/age-identity.txt \
  bash deploy/scripts/restore-postgres-offsite.sh backups/gamelink-YYYYMMDDTHHMMSSZ.dump.age
```

The helper decrypts into a mode-700 temporary directory, invokes the existing destructive restore script, and removes the plaintext dump on exit. Keep the age identity offline or in a separate secret manager; losing it makes the encrypted backups unrecoverable. For unattended encrypted off-site backups, install `age` and `rclone` on the Docker host, configure an rclone remote, and add these values to the root `.env`:

```dotenv
AGE_RECIPIENT=age1...
OFFSITE_RCLONE_REMOTE=backup-remote:bucket/gamelink
```

The recipient is a public encryption recipient. Keep the matching age identity/private key offline in a separate recovery location. The off-site script creates a temporary plaintext dump in a mode-700 temporary directory, encrypts it with age, removes the temporary plaintext on exit, uploads only the encrypted artifact with `rclone copyto`, and keeps a local encrypted copy according to `RETENTION_DAYS`. It refuses to run without both settings and both tools.

A daily systemd timer is included. On a host where the repository is installed at `/opt/gamelink`, copy the unit files and enable them:

```sh
sudo install -m 0644 deploy/systemd/gamelink-backup.service /etc/systemd/system/
sudo install -m 0644 deploy/systemd/gamelink-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now gamelink-backup.timer
sudo systemctl start gamelink-backup.service
sudo systemctl status gamelink-backup.timer
sudo journalctl -u gamelink-backup.service
```

The service expects the repository and root `.env` at `/opt/gamelink`; adjust both unit paths if installed elsewhere. Configure the rclone remote for the same service account (the example runs as root). The timer runs daily at 02:15 UTC with up to 15 minutes of jitter and catches up after downtime. Alert on non-zero service results and verify remote object retention and restore drills. Off-site object lifecycle/deletion policy remains a separate storage-provider configuration.
