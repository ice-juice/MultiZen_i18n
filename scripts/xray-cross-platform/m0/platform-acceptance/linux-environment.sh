#!/bin/sh
# Read-only capability inventory; never installs packages or starts a session bus.
set -eu
value() { printf '%s\t%s\n' "$1" "$2"; }
value kernel "$(uname -sr)"
value machine "$(uname -m)"
value uid "$(id -u)"
if [ -r /etc/os-release ]; then
  . /etc/os-release
  value distribution_id "${ID:-unknown}"
  value distribution_version "${VERSION_ID:-unknown}"
fi
for name in cc gcc clang cmake pkg-config node python3 dbus-daemon dbus-send gdbus secret-tool gnome-keyring-daemon kwalletd5 kwalletd6 Xvfb; do
  if command -v "$name" >/dev/null 2>&1; then value "tool_$name" present; else value "tool_$name" absent; fi
done
for pair in 'glibc_loader:/lib64/ld-linux-x86-64.so.2' 'musl_loader:/lib/ld-musl-x86_64.so.1' 'x11_socket:/tmp/.X11-unix/X0' 'system_dbus:/run/dbus/system_bus_socket'; do
  name=${pair%%:*}; target=${pair#*:}
  if [ -e "$target" ]; then value "$name" present; else value "$name" absent; fi
done
for name in DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS; do
  case "$name" in
    DISPLAY) item=${DISPLAY:-};;
    WAYLAND_DISPLAY) item=${WAYLAND_DISPLAY:-};;
    XDG_RUNTIME_DIR) item=${XDG_RUNTIME_DIR:-};;
    DBUS_SESSION_BUS_ADDRESS) item=${DBUS_SESSION_BUS_ADDRESS:-};;
  esac
  if [ -n "$item" ]; then value "env_$name" present; else value "env_$name" absent; fi
done
if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then value session_bus_socket present; else value session_bus_socket absent; fi
