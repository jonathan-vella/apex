#!/usr/bin/env bash
set -euo pipefail
npm run build:plugins
npm run validate:plugins
