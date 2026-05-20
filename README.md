---
name: sniproxy docker container
overview: Отдельный Docker-контейнер sniproxy-sync со своим docker-compose.yml. Автоматически получает inbound-ы из remnanode через unix-socket, генерирует конфиг sniproxy и обновляет при изменениях. Деплоится через Ansible на все ноды.
todos:
  - id: dockerfile
    content: Создать Dockerfile (alpine + sniproxy + nodejs)
    status: completed
  - id: sync-daemon
    content: "Написать sync-daemon.js: polling, парсинг, генерация конфига, управление sniproxy"
    status: completed
  - id: entrypoint
    content: "Написать entrypoint.sh: запуск sync-daemon"
    status: completed
  - id: compose
    content: docker-compose.yml для sniproxy-sync (network:host, /proc volume)
    status: completed
  - id: ansible-role
    content: "Ansible role: деплой compose + nftables на ноды"
    status: completed
  - id: build-push
    content: Собрать образ, протестировать на текущей ноде (158.160.251.5)
    status: completed
isProject: false
---

# Docker-контейнер sniproxy-sync (отдельный compose)

## Архитектура

```mermaid
flowchart TD
    Client["Клиент :443"] --> NFT["nftables (accept 443)"]
    NFT --> SniproxyContainer["Docker: sniproxy-sync :443"]
    SniproxyContainer -->|"SNI=ok.ru"| RW["remnanode :45402"]
    SniproxyContainer -->|"SNI=2gis.ru"| RW2["remnanode :45404"]
    SniproxyContainer -->|"poll /proc every 30s"| Proc["/proc (host)"]
    Proc -->|"socket path + token"| RW
```



## На каждой ноде — два отдельных compose

```
/root/node/docker-compose-prod.yml     ← remnanode (уже есть, не трогаем)
/root/sniproxy/docker-compose.yml      ← sniproxy-sync (новый, отдельный)
```

## docker-compose.yml для sniproxy-sync

```yaml
services:
  sniproxy:
    image: ghcr.io/your-org/sniproxy-sync:latest
    container_name: sniproxy-sync
    network_mode: host
    restart: always
    environment:
      - SYNC_INTERVAL=30
      - LISTEN_PORT=443
    volumes:
      - /proc:/host-proc:ro
      - sniproxy-data:/data

volumes:
  sniproxy-data:
```

- `network_mode: host` — sniproxy слушает :443 напрямую на хосте
- `/proc:/host-proc:ro` — доступ к процессам хоста (находим rw-core, его socket и token)
- `/data` — персистентный volume для текущего конфига и backup

## Docker-образ sniproxy-sync

```dockerfile
FROM alpine:3.20

RUN apk add --no-cache sniproxy nodejs procps

COPY sync-daemon.js /app/sync-daemon.js
COPY entrypoint.sh /app/entrypoint.sh

RUN chmod +x /app/entrypoint.sh

ENTRYPOINT ["/app/entrypoint.sh"]
```

`entrypoint.sh`:

```bash
#!/bin/sh
# Start sync daemon in background (manages sniproxy lifecycle)
node /app/sync-daemon.js
```

## sync-daemon.js — основная логика

Бесконечный цикл каждые SYNC_INTERVAL секунд:

1. Сканирует `/host-proc/` — ищет процесс `rw-core`
2. Читает `/host-proc/PID/cmdline` — извлекает socket path и token
3. Подключается к unix-socket: `GET /internal/get-config?token=...`
4. Парсит inbound-ы: `port` + `realitySettings.serverNames[0]`
5. Генерирует sniproxy.conf в памяти
6. Сравнивает md5 с `/data/sniproxy.conf`
7. Если изменился:
  - Сохраняет backup в `/data/sniproxy.conf.bak`
  - Пишет новый `/data/sniproxy.conf`
  - Отправляет SIGHUP процессу sniproxy (graceful reload)
  - Если sniproxy упал — запускает заново
8. Если sniproxy не запущен — запускает с текущим конфигом
9. Health check: проверяет что порт 443 слушается

При старте контейнера: ждёт пока remnanode поднимется (retry loop), затем генерирует первый конфиг и запускает sniproxy.

## nftables на хосте

Остаётся как есть (настраивается один раз через Ansible или вручную):

```
table inet filter {
  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
    ip protocol icmp accept
    ip6 nexthdr ipv6-icmp accept
    tcp dport 22 accept
    tcp dport 443 accept
    ip saddr {{ panel_ip }} accept
    ip saddr {{ monitoring_ip }} tcp dport 9100 accept
  }
  chain forward { type filter hook forward priority 0; policy drop; }
  chain output { type filter hook output priority 0; policy accept; }
}
```

## Ansible role для деплоя

```
ansible/
  inventory/hosts.yml
  roles/
    sniproxy-node/
      tasks/main.yml
      templates/
        docker-compose.yml.j2
        nftables.conf.j2
      defaults/main.yml       # panel_ip, monitoring_ip, image_tag
  playbooks/
    deploy-sniproxy.yml
```

Деплой на все ноды:

```bash
ansible-playbook playbooks/deploy-sniproxy.yml
```

Деплой на одну ноду:

```bash
ansible-playbook playbooks/deploy-sniproxy.yml -l node-name
```

## Структура файлов проекта (сборка образа)

```
sniproxy-sync/
  Dockerfile
  sync-daemon.js
  entrypoint.sh
  .dockerignore
```

## Workflow

- Добавил inbound в RemnaWave панели → через 30 сек sniproxy на ноде обновился
- Ребут ноды → контейнер стартует, ждёт remnanode, генерирует конфиг, запускает sniproxy
- Новая нода → `ansible-playbook -l new-node`, добавить ноду в панель — готово

