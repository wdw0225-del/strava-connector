#!/bin/bash
# macOS 双击运行入口（.command 双击会在「终端」里执行）
cd "$(dirname "$0")" || exit 1
bash ./install.sh
echo
read -n 1 -s -r -p "按任意键关闭这个窗口…"
