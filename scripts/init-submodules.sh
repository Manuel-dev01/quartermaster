#!/usr/bin/env bash
# Fetch only the Solidity sources we compile (shallow). `git submodule update --init --recursive` also pulls
# the delegation framework's passkey crypto libs (FCL/SCL, large histories) that Quartermaster doesn't build.
# core.longpaths: the nested submodule paths pass Windows' 260-character limit when the repo sits in a deep folder
# ("Filename too long"); the setting is ignored on macOS and Linux.
set -euo pipefail
cd "$(dirname "$0")/.."
git config core.longpaths true
git -c core.longpaths=true submodule update --init --depth 1 \
  contracts/lib/forge-std contracts/lib/openzeppelin-contracts \
  contracts/lib/delegation-framework contracts/lib/erc-8004-contracts
git -C contracts/lib/delegation-framework config core.longpaths true
git -c core.longpaths=true -C contracts/lib/delegation-framework submodule update --init --depth 1 \
  lib/openzeppelin-contracts lib/erc7579-implementation lib/account-abstraction lib/forge-std
echo "Submodules ready."
