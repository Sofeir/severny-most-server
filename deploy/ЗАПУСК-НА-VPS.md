# Запуск на VPS (Ubuntu 22.04 или 24.04)

Нужно купить: VPS в России (хватит 1 ядра, 1 ГБ памяти, 10 ГБ диска) и домен. База остаётся SQLite: для сервисного центра её хватает, отдельный Postgres не нужен. Хранение в РФ выполняется, раз VPS российский.

`ВАШ-ДОМЕН` ниже заменить на свой. В DNS домена добавить запись A на IP сервера.

## 1. Подготовка сервера (под root)

```
apt update && apt install -y curl caddy
curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && apt install -y nodejs
useradd --system --home /opt/severny-most sm
mkdir -p /opt/severny-most /var/lib/severny-most && chown sm /var/lib/severny-most
```

## 2. Загрузить файлы (с вашего компьютера, PowerShell)

Папки `сервер` и `сайт` лежат рядом, на сервере они называются `server` и `сайт`:

```
scp -r "сервер" root@IP:/opt/severny-most/server
scp -r "сайт" root@IP:/opt/severny-most/сайт
```

Папки `data` и `outbox` с тестовыми данными загружать не нужно: удалите их на сервере, если попали.

## 3. Настройки и запуск (на сервере)

```
cp /opt/severny-most/server/deploy/env.example /etc/severny-most.env
nano /etc/severny-most.env        # домен, почта, пароль почты
chmod 600 /etc/severny-most.env
cp /opt/severny-most/server/deploy/severny-most.service /etc/systemd/system/
cp /opt/severny-most/server/deploy/Caddyfile /etc/caddy/Caddyfile
nano /etc/caddy/Caddyfile         # вписать домен
systemctl enable --now severny-most && systemctl restart caddy
```

Открыть `https://ВАШ-ДОМЕН`: сайт, форма заявки и `/cabinet` должны работать. Логи: `journalctl -u severny-most -f`.

## 4. Завести сотрудников

```
sudo -u sm bash /opt/severny-most/server/deploy/run.sh --staff почта-матвея admin Матвей
sudo -u sm bash /opt/severny-most/server/deploy/run.sh --staff почта-стаса admin Стас
sudo -u sm bash /opt/severny-most/server/deploy/run.sh --staff почта-семёна admin Семён
sudo -u sm bash /opt/severny-most/server/deploy/run.sh --staff почта-ивана master Иван
```

Каждому придёт письмо со ссылкой на пароль. Роли: `admin` (всё, в том числе приём и выдача), `master` (оценка, ремонт, «готово»), `reception` (приём, выдача, назначение мастера; без цен). Сейчас Стас админ и он же приёмщик: права приёмщика входят в админа, отдельно заводить не нужно. Если Стас передаст приём другому человеку, завести его с ролью `reception`.

## 5. Копия базы каждую ночь

```
mkdir -p /var/backups/sm && chown sm /var/backups/sm
echo '0 3 * * * sm bash /opt/severny-most/server/deploy/run.sh --backup /var/backups/sm/sm-$(date +\%a).db' > /etc/cron.d/sm-backup
```

Хранятся копии за 7 дней (по дню недели). Раз в неделю скачивайте одну к себе: диск сервера не вечен.

## Обновление

Заменить файлы тем же `scp` и выполнить `systemctl restart severny-most`.

## Перед запуском проверить

- Письма доходят до обычного ящика, а не в «Спам» (на домене нужны записи SPF и DKIM, их даёт почтовый сервис).
- `https://ВАШ-ДОМЕН/cabinet` открывается, вход админа работает.
- GitHub Pages остаётся демо без почты: форма там никуда не отправляет. Адрес в рекламе и на картах ставьте на свой домен.
