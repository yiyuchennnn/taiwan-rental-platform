#!/usr/bin/env bash
set +x
set -euo pipefail

visible_password=0
if [[ ${1:-} == --show-password ]]; then
  visible_password=1
  shift
fi
if [[ $# -ne 1 || -z "$1" ]]; then
  printf '請在指令最後指定原本的草稿名稱。\n' >&2
  exit 1
fi

reset_script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
printf '信安預備站會員密碼重設。連線網址與 Email 採隱藏輸入。\n'
IFS= read -r -p 'xinan-staging-db 的 Service ID: ' render_db_service </dev/tty
IFS= read -r -s -p 'External Database URL: ' render_db_url </dev/tty
printf '\n'
IFS= read -r -s -p '原刊登者的註冊 Email（隱藏）: ' original_publisher_email </dev/tty
printf '\n'
if [[ $visible_password -eq 1 ]]; then
  IFS= read -r -p '新會員密碼（12～128 字元，這一欄會顯示）: ' new_publisher_password </dev/tty
else
  IFS= read -r -s -p '新會員密碼（12～128 字元，隱藏）: ' new_publisher_password </dev/tty
  printf '\n'
fi
IFS= read -r -s -p '再輸入一次新密碼（隱藏）: ' confirm_publisher_password </dev/tty
printf '\n'

printf '%s\0' "$render_db_service" "$render_db_url" "$original_publisher_email" "$1" \
  "$new_publisher_password" "$confirm_publisher_password" |
  node --import tsx "$reset_script_dir/reset-staging-publisher-password.ts"
