# db-backup

Portable TypeScript CLI for MySQL backups using proven system tools: `mysqldump`, `zstd` or `gzip`, and optional `rclone` upload.

## Local Development

```bash
npm install
npm run dev -- --help
npm run test
npm run test:coverage
npm run build
```

Coverage is intentionally configured at 100% for statements, branches, functions, and lines. `src/bin.ts` is excluded because it is only the executable wiring layer; all command behavior is tested through injected adapters. `src/types.ts` is excluded because it contains TypeScript-only interfaces with no runtime behavior.

## Install

```bash
npm install -g .
db-backup init
db-backup doctor
db-backup backup
```

User config is stored in `~/.config/db-backup/config.json` and `~/.config/db-backup/secrets.env`. When run as root, paths switch to `/etc/db-backup/config.json` and `/etc/db-backup/secrets.env`. The secrets file is written with mode `600` where supported.

## Init Flow

`db-backup init` asks for MySQL host, port, user, password, database names or `all`, local backup directory, compression, optional rclone remote, restore sanity testing, retention days, and optional healthcheck URL. Non-secret settings go to JSON. The MySQL password goes to `secrets.env`.

## Google Drive With rclone

```bash
rclone config
rclone lsf gdrive:
```

Use a target such as `gdrive:server-backups/mysql` during `db-backup init`. The tool uploads completed backup artifacts only; it does not upload the secrets file.

## VPS Systemd Timer

```bash
sudo db-backup install-timer --time 03:00
sudo systemctl daemon-reload
sudo systemctl enable --now db-backup.timer
systemctl list-timers db-backup.timer
```

When not running as root, `install-timer` prints the service and timer content plus the required sudo commands.

## Manual Restore

The backup files are ordinary SQL dumps, optionally compressed.

```bash
zstd -d app_db_2026-06-22_03-00-00.sql.zst -o app_db.sql
# or:
gzip -d -c app_db_2026-06-22_03-00-00.sql.gz > app_db.sql

mysql --host 127.0.0.1 --port 3306 --user backup_user -p -e 'CREATE DATABASE restored_app;'
mysql --host 127.0.0.1 --port 3306 --user backup_user -p restored_app < app_db.sql
```

The original Node/Nest/Next app is not required to restore a backup manually.

## Troubleshooting

Run `db-backup doctor`. It checks Node, `mysqldump`, `mysql`, configured compression tools, `rclone`, config and secrets files, backup directory writability, DB connectivity, and rclone reachability.

## MySQL Docker Integration Notes

For manual integration testing, start a MySQL container, create a database with at least one table, run `db-backup init`, then `db-backup backup` and `db-backup test-restore`. Unit tests mock process execution so Docker is not required for CI coverage.

## Future Work

Encryption is the main extension point. A clean next step is an encryption adapter after compression and before local finalization/upload, using `age` or `gpg`, with corresponding decrypt support in `test-restore`.
