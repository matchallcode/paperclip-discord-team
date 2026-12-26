#!/usr/bin/env bash
set -euo pipefail

# Paperclip v2026.1221.0 官方 Discord 单元与集成测试基线复现脚本
#
# 安全边界：
# 1. 仅在独立临时目录（或用户通过 --existing-dir 指定的外部只读/独立目录）中运行；
# 2. 绝不修改当前仓库工作树、绝不触碰宿主机既有 Paperclip 服务/配置/系统代理；
# 3. 全程离线运行（基于上游 embedded-postgres 与测试夹具），不连接真实 Discord API，不需真实 Token。

PAPERCLIP_REPO_URL="${PAPERCLIP_REPO_URL:-https://github.com/paperclipai/paperclip.git}"
PAPERCLIP_REF="${PAPERCLIP_REF:-v2026.1221.0}"
PAPERCLIP_EXPECTED_SHA="${PAPERCLIP_EXPECTED_SHA:-f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7}"
EXISTING_DIR="${PAPERCLIP_UPSTREAM_DIR:-}"
KEEP_TEMP="${KEEP_TEMP:-0}"
UNIT_ONLY=0
SKIP_INSTALL=0

usage() {
  cat <<'EOF'
用法:
  ./scripts/verify-upstream-baseline.sh [选项]

选项:
  --existing-dir <dir>   复用已有的独立 paperclip 克隆目录（完全离线可跑，不发起 git clone）
  --ref <git-ref>        指定上游 tag/branch/SHA（默认: v2026.1221.0）
  --expected-sha <sha>   期望核对的完整 commit SHA（默认: f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7；传入空串跳过严格比对）
  --unit-only            仅运行 Discord 单元测试（8 套件 / 194 用例），跳过 embedded-postgres 集成测试
  --skip-install         复用 --existing-dir 中已安装的 node_modules，跳过 pnpm install
  --keep-temp            执行完毕保留临时克隆目录以便排查
  -h, --help             显示帮助信息

环境变量覆盖:
  PAPERCLIP_REPO_URL, PAPERCLIP_REF, PAPERCLIP_EXPECTED_SHA, PAPERCLIP_UPSTREAM_DIR, KEEP_TEMP=1
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --existing-dir)
      EXISTING_DIR="${2:-}"
      shift 2
      ;;
    --ref)
      PAPERCLIP_REF="${2:-}"
      shift 2
      ;;
    --expected-sha)
      PAPERCLIP_EXPECTED_SHA="${2:-}"
      shift 2
      ;;
    --unit-only)
      UNIT_ONLY=1
      shift
      ;;
    --skip-install)
      SKIP_INSTALL=1
      shift
      ;;
    --keep-temp)
      KEEP_TEMP=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "错误：未知参数 $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "错误：未找到必需命令 '$1'，请先确认已安装并在 PATH 中可用。" >&2
    exit 1
  fi
}

require_cmd git
require_cmd node
require_cmd pnpm

NODE_VERSION="$(node -v)"
NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])")"
NODE_MINOR="$(node -p "Number(process.versions.node.split('.')[1])")"
if (( NODE_MAJOR < 24 || (NODE_MAJOR == 24 && NODE_MINOR < 11) )); then
  echo "错误：Paperclip v2026.1221.0 要求 Node >= 24.11.0，当前为 ${NODE_VERSION}" >&2
  exit 1
fi

echo "==> 工具链检查通过: node ${NODE_VERSION}, pnpm $(pnpm -v)"

TEMP_DIR=""
cleanup() {
  if [[ -n "${TEMP_DIR}" && -d "${TEMP_DIR}" ]]; then
    if [[ "${KEEP_TEMP}" == "1" ]]; then
      echo "==> 已按要求保留临时目录: ${TEMP_DIR}"
    else
      rm -rf "${TEMP_DIR}"
    fi
  fi
}
trap cleanup EXIT

if [[ -n "${EXISTING_DIR}" ]]; then
  if [[ ! -d "${EXISTING_DIR}/.git" ]]; then
    echo "错误：--existing-dir 不是有效的 git 仓库目录: ${EXISTING_DIR}" >&2
    exit 1
  fi
  TARGET_DIR="${EXISTING_DIR}"
  echo "==> 复用已有上游目录: ${TARGET_DIR}"
else
  TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/paperclip-baseline-XXXXXX")"
  TARGET_DIR="${TEMP_DIR}/paperclip"
  echo "==> 在独立临时目录浅克隆 ${PAPERCLIP_REPO_URL} (${PAPERCLIP_REF})..."
  git clone --depth 1 --branch "${PAPERCLIP_REF}" "${PAPERCLIP_REPO_URL}" "${TARGET_DIR}"
fi

ACTUAL_SHA="$(git -C "${TARGET_DIR}" rev-parse HEAD)"
echo "==> 已检出 Paperclip Commit SHA: ${ACTUAL_SHA}"

if [[ -n "${PAPERCLIP_EXPECTED_SHA}" && "${ACTUAL_SHA}" != "${PAPERCLIP_EXPECTED_SHA}" ]]; then
  echo "警告：当前 SHA (${ACTUAL_SHA}) 与预设基线 (${PAPERCLIP_EXPECTED_SHA}) 不一致！" >&2
  echo "      若你在验证其他版本，请显式传入 --expected-sha \"\" 或对应 SHA。" >&2
  exit 1
fi

pushd "${TARGET_DIR}" >/dev/null

if [[ "${SKIP_INSTALL}" == "0" ]]; then
  echo "==> 安装上游锁定依赖 (pnpm install --frozen-lockfile)..."
  pnpm install --frozen-lockfile
  echo "==> 链接 workspace 与插件构建依赖..."
  node scripts/ensure-workspace-package-links.mjs
  node scripts/ensure-plugin-build-deps.mjs
else
  echo "==> 已跳过依赖安装 (--skip-install)"
fi

echo ""
echo "==> [1/2] 运行官方 Discord 单元测试 (期望基线: 8 套件 / 194 用例)..."
pnpm exec vitest run server/src/services/chat-discord*.test.ts

if [[ "${UNIT_ONLY}" == "0" ]]; then
  echo ""
  echo "==> [2/2] 运行官方 Discord 集成测试 (embedded-postgres, 期望基线: 5 套件 / 89 用例)..."
  pnpm exec vitest run server/src/__tests__/chat-channels/discord-*.integration.test.ts
else
  echo ""
  echo "==> 已跳过集成测试 (--unit-only)"
fi

popd >/dev/null

echo ""
echo "========================================================================"
echo "Paperclip 上游 Discord 离线基线验证完成"
echo "  Ref          : ${PAPERCLIP_REF}"
echo "  Verified SHA : ${ACTUAL_SHA}"
echo "  Node / pnpm  : ${NODE_VERSION} / $(pnpm -v)"
echo "  说明         : 本脚本仅验证上游离线单元与 embedded-postgres 集成测试，"
echo "                 不包含真实 Discord 4-Bot 联调、移动端 UI、macOS 休眠/冷重启"
echo "                 或真实 Codex/Antigravity/Muse 凭据验收（均标为 UNTESTED LIVE）。"
echo "========================================================================"
