#!/bin/bash
# BHMRP · DSH 投影构建（唯一权威命令——84 号原式的勘误版）
# 批16 实测：MRP_API_BASE_URL 必须为 /bhmrp（不带 /api 后缀）——
# 带 /bhmrp/api 会与 api-client 自身的 /api/v1 路径拼成 /api/api/v1 双段 404（投影模式 API 全挂的隐藏根因）。
# 用法：在 staging 仓根执行 ./tools/build-preview.sh
set -e
cd "$(dirname "$0")/.."
MRP_API_BASE_URL=/bhmrp npx vite build apps/preview --base=/bhmrp/ --outDir "$(pwd)/tools/dsh-plugin/dist/preview" --emptyOutDir
