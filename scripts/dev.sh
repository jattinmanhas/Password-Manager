#!/usr/bin/env sh
# First-time local setup: create env files from the tracked examples (without
# overwriting existing ones), then start PostgreSQL + the API in Docker.
set -eu

cd "$(dirname "$0")/.."

[ -f backend/.env ] || cp backend/.env.example backend/.env
[ -f web/.env ] || cp web/.env.example web/.env

docker compose up --build
