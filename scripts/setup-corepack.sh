#!/bin/sh
set -eu

# Node 26 ships without Corepack. Install it under the supplied prefix.
prefix=$1
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT

wget -qO "$archive" https://registry.npmjs.org/corepack/-/corepack-0.37.0.tgz
checksum=514c0655b4f1ef3deda2b51d2625ee957ca16d4e53d4a0a95da984e6897408ea0ed7bf9bae97f6ea3cb97a166f1b42e8e2d8f6291235fdcee8424858196ad38b
printf '%s  %s\n' "$checksum" "$archive" | sha512sum -c -

mkdir -p "$prefix/bin"
tar -xzf "$archive" -C "$prefix" --strip-components=1
ln -sf ../dist/corepack.js "$prefix/bin/corepack"
"$prefix/bin/corepack" enable --install-directory "$prefix/bin" yarn
