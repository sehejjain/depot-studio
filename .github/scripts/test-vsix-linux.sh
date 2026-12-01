#!/usr/bin/env bash
set -euo pipefail

export P4_WORKBENCH_VSIX
P4_WORKBENCH_VSIX=$(realpath "${1:?Pass the VSIX to install}")
tools_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/depot-tools.XXXXXXXX")
perforce=https://package.perforce.com/apt/ubuntu/pool/release/p/perforce
(
  cd "$tools_dir"
  curl -fsSL --retry 3 "$perforce/p4-cli-base_2025.2-3148719~noble_amd64.deb" -o cli.deb
  curl -fsSL --retry 3 "$perforce/p4-server-base-25.2_2025.2-3148719~noble_amd64.deb" -o server.deb
  curl -fsSL --retry 3 https://update.code.visualstudio.com/1.146.0/linux-x64/stable -o code.tar.gz
  sha256sum --check <<'SUMS'
6a22cf8d037a1de6d72f0fe668453fe5dedda38dad84d9aa60396afca0089bc6  cli.deb
44d5893f12f5b99d73c641b71207aa2349d1df543cc7df6cf729ccbc2e1f237b  server.deb
cbdb7bde3d358c7297cf1d9d6adc16dfb1d9d0179501fb2c152df48593e39e3600  code.tar.gz
SUMS
  dpkg-deb --extract cli.deb .
  dpkg-deb --extract server.deb .
  tar -xzf code.tar.gz
)
export VSCODE_BIN="$tools_dir/VSCode-linux-x64/code"
export P4_BIN="$tools_dir/opt/perforce/bin/p4"
export P4D_BIN="$tools_dir/opt/perforce/sbin/p4d.25.2"
xvfb-run -a node test/host.cjs
