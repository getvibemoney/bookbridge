# community-webseeds-p2p

Опциональный внешний референсный плагин для BookBridge Plugin SDK (`apiVersion: 1`).

- Реализует клиентский разбор BEP 19 (`url-list` HTTPS WebSeeds) для открытых архивов (Internet Archive, Academic Torrents, Creative Commons).
- По умолчанию работает **только в режиме HTTPS WebSeeds** (без WebRTC-утечки реального IP).
- Передаёт **0 байт** и оставляет **0 логов** на сервере BookBridge.
- Подключается вручную через `Настройки → Пользовательские плагины` с явным Opt-In согласием.
