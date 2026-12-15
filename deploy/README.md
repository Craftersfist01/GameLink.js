# Docker production deployment

This is a reference deployment, not a hosted service. It runs the GameLink backend, PostgreSQL, Redis and Caddy. Coturn is optional and is enabled with the Compose `turn` profile.

## Prerequisites

- Docker Engine and the Docker Compose plugin.
- A public server with DNS A/AAAA records for `APP_DOMAIN`.
- Firewall access for TCP 80/443; if enabling TURN, also open the ports documented below.
- A trusted application service that issues short-lived GameLink HMAC player tokens. This stack does not create user accounts or issue player tokens.

## Configure and start

From the repository root:

```sh
cp deploy/.env.example .env
# Edit .env and replace every placeholder.
docker compose --env-file .env -f deploy/docker-compose.yml config
docker compose --env-file .env -f deploy/docker-compose.yml up -d --build
docker compose --env-file .env -f deploy/docker-compose.yml ps
```

Caddy obtains and renews the HTTPS certificate for `APP_DOMAIN`. It reverse-proxies HTTP API traffic and WebSocket upgrades to the private backend service. The app is not published directly to the host. PostgreSQL and Redis are on an internal Docker network and have persistent named volumes.

The database URL and Redis URL must use the internal service names `postgres` and `redis`. URL-encode special characters in credentials. Set `REPLICA_REGISTRY_SECRET` to a separate random value of at least 32 bytes; keep it on trusted game/backend servers only. Use long random secrets; do not commit `.env`.

## Optional TURN relay

1. Set `TURN_URLS` to public URLs, for example `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp`.
2. Set `TURN_SHARED_SECRET` to the same secret used by coturn.
3. Set `realm` and `server-name` in `deploy/coturn/turnserver.conf` to the TURN hostname, and set its `static-auth-secret` to the exact same secret.
4. Place valid `fullchain.pem` and `privkey.pem` files in `deploy/certificates/`. The directory is deliberately excluded from Git.
5. Point the TURN hostname to this server and open UDP/TCP 3478, TCP 5349, and UDP/TCP 49160-49200 in the host firewall and provider firewall.
6. Start the optional service:

```sh
docker compose --env-file .env -f deploy/docker-compose.yml --profile turn up -d
```

Coturn is exposed directly, not proxied through Caddy. Certificate renewal for the TURN hostname is deployment-specific; arrange a secure renewal/copy process and restart coturn after certificate rotation. Do not enable the TURN profile with the placeholder config.

## Operations

- Check `GET https://APP_DOMAIN/health` and container health.
- Back up PostgreSQL with `pg_dump` and test restore regularly. Redis Pub/Sub events are transient and are not durable game messages.
- Persist named volumes on reliable storage and monitor disk usage.
- Configure host-level firewalling, OS updates, Docker updates, log shipping, alerting and resource limits.
- Rotate HMAC, TURN, database and Redis secrets deliberately; token and TURN secret rotation may require a coordinated rollout.
- The example does not configure multi-region failover, managed backups, autoscaling, intrusion detection or service-level objectives.

Do not expose PostgreSQL or Redis ports publicly. For production, use a managed database/cache or harden the host, storage, backup and recovery process to your requirements.


## Optional metrics and backups

For protected Prometheus metrics, a provisioned Grafana dashboard and PostgreSQL backup/restore scripts, follow [deploy/monitoring/README.md](monitoring/README.md). The monitoring overlay binds Prometheus and Grafana to localhost only. It does not schedule backups or provide off-host storage automatically.
