#!/bin/sh
set -eu

fail() {
    printf 'remotes installer: %s\n' "$*" >&2
    exit 1
}

cleanup() {
    if [ -n "$work" ]; then rm -rf -- "$work"; fi
    if [ -n "$wrapper" ]; then rm -rf -- "$wrapper"; fi
    rmdir -- "$lock"
}

main() {
    version=${REMOTES_VERSION:-v1.1.0}
    printf '%s\n' "$version" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' ||
        fail "Expected a version such as v1.1.0."

    case "$(uname -s)" in
        Linux) system=linux; extension=tar.gz ;;
        Darwin) system=macos; extension=tar.gz ;;
        MINGW*|MSYS*|CYGWIN*) system=windows; extension=zip ;;
        *) fail "Unsupported operating system: $(uname -s)." ;;
    esac
    case "$(uname -m)" in
        x86_64|amd64) arch=x64 ;;
        aarch64|arm64) arch=arm64 ;;
        *) fail "Unsupported architecture: $(uname -m)." ;;
    esac
    native=remotes-launcher
    if [ "$system" = windows ]; then native="$native.exe"; fi
    artifact="remotes-$version-$system-$arch.$extension"
    release=${REMOTES_RELEASE_URL:-https://github.com/reubenduncan/remotes/releases/download/$version}
    root=${REMOTES_INSTALL_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/remotes}
    bin=${REMOTES_BIN_DIR:-$HOME/.local/bin}
    mkdir -p -- "$root" "$bin"
    root=$(CDPATH='' cd -- "$root" && pwd)
    bin=$(CDPATH='' cd -- "$bin" && pwd)

    lock="$root/.install-lock"
    mkdir -- "$lock" || fail "Another installation holds $lock."
    work=
    wrapper=
    trap cleanup EXIT
    trap 'exit 1' HUP INT TERM

    launcher="$bin/remotes"
    if [ -L "$launcher" ] ||
        { [ -e "$launcher" ] &&
          { [ ! -f "$launcher" ] ||
            ! grep -Fxq '# Managed by the Remotes installer.' "$launcher"; }; }; then
        fail "$launcher already exists. Choose a different REMOTES_BIN_DIR."
    fi

    work=$(mktemp -d "$root/.download.XXXXXX")
    curl -fsSL -- "${release%/}/SHA256SUMS" > "$work/SHA256SUMS"
    expected=$(awk -v name="$artifact" '$2 == name { print $1 }' "$work/SHA256SUMS")
    printf '%s\n' "$expected" | grep -Eq '^[a-f0-9]{64}$' ||
        fail "Could not find the checksum for $artifact."
    curl -fsSL -- "${release%/}/$artifact" > "$work/$artifact"
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum < "$work/$artifact")
    elif command -v shasum >/dev/null 2>&1; then
        actual=$(shasum -a 256 < "$work/$artifact")
    else
        fail "Install sha256sum or shasum to verify the package."
    fi
    [ "${actual%% *}" = "$expected" ] || fail "SHA-256 mismatch for $artifact."

    target="$root/$version-$system-$arch"
    bundle=$target
    if [ -L "$target" ]; then
        fail "$target is a symbolic link. Choose a different REMOTES_INSTALL_ROOT."
    elif [ ! -e "$target" ]; then
        if [ "$extension" = zip ]; then
            unzip -q "$work/$artifact" -d "$work"
        else
            tar -xzf "$work/$artifact" -C "$work"
        fi
        [ -f "$work/remotes/src/cli.mjs" ] || fail "Archive is missing the Remotes application."
        chmod +x "$work/remotes/remotes"
        printf '%s\n' "$expected" > "$work/remotes/archive.sha256"
        bundle="$work/remotes"
    elif [ ! -f "$target/src/cli.mjs" ] || [ ! -x "$target/remotes" ]; then
        fail "$target already exists and is incomplete. Choose a different REMOTES_INSTALL_ROOT."
    fi

    entry="$target/remotes"
    if [ -f "$bundle/bin/$native" ]; then
        [ "$(cat "$bundle/archive.sha256")" = "$expected" ] ||
            fail "This installed version has a different archive checksum."
        curl -fsSL -- "${release%/}/SHA256SUMS.sig" > "$work/SHA256SUMS.sig"
        managed="$root/launcher/$native"
        mkdir -p -- "$root/launcher"
        new_launcher=
        if [ ! -e "$managed" ]; then
            cp -- "$bundle/bin/$native" "$work/$native"
            chmod +x "$work/$native"
            mv -- "$work/$native" "$managed"
            new_launcher=$managed
        fi
        manifest="$work/SHA256SUMS"
        signature="$work/SHA256SUMS.sig"
        if [ "$system" = windows ] && command -v cygpath >/dev/null 2>&1; then
            manifest=$(cygpath -w "$manifest")
            signature=$(cygpath -w "$signature")
            bundle=$(cygpath -w "$bundle")
        fi
        if ! "$managed" --activate-installed "$version" "$manifest" "$signature" "$bundle"; then
            if [ -n "$new_launcher" ]; then unlink "$new_launcher"; fi
            fail "Could not activate $version."
        fi
        entry=$managed
    elif [ -e "$root/current.json" ]; then
        fail "Choose a managed release for this installation."
    elif [ "$bundle" != "$target" ]; then
        mv -- "$bundle" "$target"
    fi

    wrapper=$(mktemp -d "$bin/.remotes.XXXXXX")
    escaped=$(printf '%s' "$entry" | sed "s/'/'\\\\''/g")
    printf '#!/bin/sh\n# Managed by the Remotes installer.\nexec '\''%s'\'' "$@"\n' "$escaped" > "$wrapper/remotes"
    chmod +x "$wrapper/remotes"
    mv -f -- "$wrapper/remotes" "$launcher"

    printf 'Installed remotes %s at %s\n' "$version" "$launcher"
    case ":${PATH:-}:" in
        *":$bin:"*) ;;
        *) printf 'Add %s to your PATH to run remotes by name.\n' "$bin" ;;
    esac
}

main "$@"
