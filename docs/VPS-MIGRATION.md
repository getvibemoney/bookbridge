# Перенос BookBridge 2.0 на собственный VPS (Cloudflare ↔ Self-Hosted)

BookBridge спроектирован по паттерну **Ports & Adapters** и не привязан к Cloudflare:
- Фронтенд (`cloudflare/web-next/` + `static/reader/` + `foliate-js` + `PDF.js`) собирается в чистую статику (`cloudflare/.assets/`).
- Серверная логика работает поверх стандартного Web Fetch API и тонких интерфейсов в [cloudflare/src/adapters/](../cloudflare/src/adapters):

| Порт (`cloudflare/src/adapters/`) | Реализация Cloudflare | Реализация VPS (`deploy/vps/`) |
|---|---|---|
| `DbAdapter` (`db.ts`) | Cloudflare D1 (`createD1Adapter`) | Node.js 22 `node:sqlite` (`DatabaseSync`) / PostgreSQL |
| `BlobStorageAdapter` (`blob-storage.ts`) | Cloudflare R2 (`createR2BlobAdapter`) | Локальный диск (`/data/blobs`) или MinIO / S3 |
| `RealtimeAdapter` (`realtime.ts`) | Durable Object `UserSyncDO` (`createDurableObjectRealtimeAdapter`) | Node WebSocket / Redis pub/sub |
| `MailAdapter` (`mail.ts`) | Cloudflare Email Service (`createCloudflareMailAdapter`) | SMTP (Nodemailer / Postfix / Resend) |
| `TranslateAdapter` (`translate.ts`) | Cloudflare Workers AI + BYOK | Локальный Ollama / OpenAI-совместимый API / BYOK |

---

## Быстрый локальный запуск на Node.js 22 (без Wrangler)

```bash
cd cloudflare && npm run build:assets && cd ..
DATA_DIR=/tmp/bookbridge-vps PORT=8788 node deploy/vps/server.mjs
```

Проверка:
```bash
curl -fsS http://127.0.0.1:8788/api/health
# {"ok":true,"service":"bookbridge-vps","runtime":"node","db":true,"storage":"fs","migrationsApplied":3}
```

---

## Продакшен-деплой через Docker Compose + Caddy (HTTPS)

1. Замените `books.example.com` в `deploy/vps/Caddyfile` и `deploy/vps/docker-compose.yml` на ваш домен.
2. Сгенерируйте `BETTER_AUTH_SECRET` (`openssl rand -hex 32`) и задайте его в `docker-compose.yml` или через Docker secrets.
3. Запустите стек:
   ```bash
   cd deploy/vps
   docker compose up -d --build
   ```
4. Проверьте healthcheck:
   ```bash
   docker compose ps
   curl -fsS https://books.example.com/api/health
   ```

---

## Миграция данных из Cloudflare D1 и R2 на VPS

1. **Экспорт базы D1:**
   ```bash
   cd cloudflare
   npx wrangler d1 export bookbridge-db --remote --output=../d1-backup.sql
   ```
   Импорт в SQLite на VPS:
   ```bash
   sqlite3 /data/bookbridge.sqlite < d1-backup.sql
   ```
2. **Экспорт файлов из R2 (через `rclone`):**
   ```bash
   rclone sync r2:bookbridge-books /data/blobs
   ```
3. **Пользовательские данные без vendor lock-in:**
   В любое время пользователь может экспортировать заметки в **W3C Web Annotation JSON-LD** или **Obsidian Markdown**, а колоду тренажёра FSRS — в **Anki TSV** через веб-интерфейс настроек.
