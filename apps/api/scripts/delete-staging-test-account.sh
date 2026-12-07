#!/usr/bin/env bash
set +x
set -euo pipefail

if [[ $# -ne 1 || -z "$1" ]]; then
  printf '請在指令最後指定 --by-email 或原本的草稿名稱。\n' >&2
  exit 1
fi

expected_draft="$1"
if [[ $expected_draft == --by-email ]]; then
  expected_draft=""
fi
delete_script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
IFS= read -r -p 'xinan-staging-db 的 Service ID: ' render_db_service </dev/tty
IFS= read -r -s -p 'External Database URL: ' render_db_url </dev/tty
printf '\n'
IFS= read -r -s -p '原註冊 Email（隱藏）: ' original_publisher_email </dev/tty
printf '\n'

run_account_cleanup() {
  printf '%s\0' "$render_db_service" "$render_db_url" "$original_publisher_email" |
    node --import tsx "$delete_script_dir/delete-staging-test-account.ts" "$@"
}

deletion_receipt="$(run_account_cleanup preview "$expected_draft")"
if [[ ! $deletion_receipt =~ ^[a-f0-9]{64}$ ]]; then
  printf '沒有收到有效的預檢結果。清除作業已停止。\n' >&2
  exit 1
fi
IFS= read -r -p '確認永久清除上述預備資料，請輸入 DELETE: ' confirm_deletion </dev/tty
if [[ $confirm_deletion != DELETE ]]; then
  printf '已結束預檢。\n'
  exit 0
fi
run_account_cleanup delete "$expected_draft" "$deletion_receipt"
