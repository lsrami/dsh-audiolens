#!/usr/bin/env bash
# dsh-audiolens — 本地安装到 DSH profile
#
# 推荐的安装方式是 dsh plugin add（npm 或 GitHub 源）；
# 这个脚本用于【本地目录直装】（开发/离线场景）。
#
# 用法:
#   ./install.sh                    # 安装到默认 profile (web)
#   ./install.sh --profile <name>   # 指定 profile
#   ./install.sh --uninstall        # 卸载
#
# 若 pnpm 在网络文件系统上失败，可改用生成的 audiolens.patch.yml
# （--patch 启动参数模式），脚本失败提示里会给指引。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE_NAME="web"
MODE="install"

while [[ $# -gt 0 ]]; do
    case $1 in
        --profile) PROFILE_NAME="$2"; shift 2 ;;
        --patch-only) MODE="patch-only"; shift ;;
        --uninstall) MODE="uninstall"; shift ;;
        --help|-h)
            cat <<'EOF'
用法: ./install.sh [--profile <name>] [--patch-only] [--uninstall]
  --profile <name>   目标 profile（默认 web）
  --patch-only       免包管理器模式：生成 audiolens.patch.yml
  --uninstall        卸载
EOF
            exit 0 ;;
        *) echo "未知参数: $1"; exit 1 ;;
    esac
done

DSH_HOME="${DSH_HOME:-${HOME}/.dsh}"
PROFILE_DIR="${DSH_HOME}/profiles/${PROFILE_NAME}"
PLUGIN_NAME="dsh-audiolens"

if [[ "${MODE}" == "uninstall" ]]; then
    echo "🗑️  卸载 ${PLUGIN_NAME}..."
    if [[ -f "${PROFILE_DIR}/package.json" ]] && grep -q "\"${PLUGIN_NAME}\"" "${PROFILE_DIR}/package.json"; then
        python3 - "${PROFILE_DIR}/package.json" "${PLUGIN_NAME}" <<'PYEOF'
import json, sys
path, name = sys.argv[1], sys.argv[2]
d = json.load(open(path))
bundles = d.get('dsh', {}).get('profile', {}).get('bundles', [])
d['dsh']['profile']['bundles'] = [b for b in bundles if b != name]
deps = d.get('dependencies', {})
deps.pop(name, None)
json.dump(d, open(path, 'w'), indent=2, ensure_ascii=False)
print(f"✓ 已移除 {name}")
PYEOF
        cd "${PROFILE_DIR}" && (pnpm remove "${PLUGIN_NAME}" 2>/dev/null || npm uninstall "${PLUGIN_NAME}" 2>/dev/null || true)
    else
        echo "ℹ️  未安装（跳过）"
    fi
    # 清理覆盖层
    rm -f "${PROFILE_DIR}/audiolens.patch.yml"
    echo "✅ 卸载完成。重启 DSH 生效。"
    exit 0
fi

echo "🔧 目标 profile: ${PROFILE_DIR}"

if [[ "${MODE}" == "patch-only" ]]; then
    # ── 覆盖层模式：直接生成 patch 文件 ──────────────────────────────────
    PATCH_FILE="${SCRIPT_DIR}/audiolens.patch.yml"
    cat > "${PATCH_FILE}" <<EOF
# dsh-audiolens 覆盖层（免包管理器安装）
# 启动: dsh --profile ${PROFILE_NAME} --patch ${PATCH_FILE} web ...
- insert:
    - id: audiolens-host
      name: '${SCRIPT_DIR}/lib/index.js'
EOF
    echo "✅ 已生成 ${PATCH_FILE}"
    echo ""
    echo "启动方式（三种任选）:"
    echo "  1. 临时:  dsh --profile ${PROFILE_NAME} --patch ${PATCH_FILE} web --no-open"
    echo "  2. 永久:  把上面的 - insert: 段追加到 ${PROFILE_DIR}/cordis.patch.yml"
    echo "  3. 注意:  --patch 必须在 web 子命令之前（launcher 参数）"
    exit 0
fi

# ── 包管理器模式 ────────────────────────────────────────────────────────────
if [[ ! -d "${PROFILE_DIR}" ]]; then
    echo "❌ profile 目录不存在: ${PROFILE_DIR}"
    exit 1
fi

echo "📦 安装包..."
cd "${PROFILE_DIR}"
if command -v pnpm &> /dev/null; then
    pnpm add "file:${SCRIPT_DIR}" || { echo "⚠️  pnpm add 失败（本机已知 EPERM 问题）"; echo "   建议改用: $0 --patch-only"; exit 1; }
else
    npm install "file:${SCRIPT_DIR}" || { echo "⚠️  npm install 失败"; exit 1; }
fi

# 加入 bundles
python3 - "${PROFILE_DIR}/package.json" "${PLUGIN_NAME}" <<'PYEOF'
import json, sys
path, name = sys.argv[1], sys.argv[2]
d = json.load(open(path))
bundles = d.setdefault('dsh', {}).setdefault('profile', {}).setdefault('bundles', [])
if name not in bundles:
    bundles.append(name)
json.dump(d, open(path, 'w'), indent=2, ensure_ascii=False)
print(f"✓ 已加入 bundles: {name}")
PYEOF

echo ""
echo "✅ 安装完成。重启 DSH 生效。"
echo "   重启会终断当前所有会话 —— 请在合适时机操作。"
