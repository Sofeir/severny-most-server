#!/bin/sh
# Запуск server.js с теми же настройками, что у службы: bash run.sh --staff почта admin Имя
set -a; . /etc/severny-most.env; set +a
cd "$(dirname "$0")/.." && exec node server.js "$@"
