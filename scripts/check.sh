#!/bin/sh
set -eu

for file in app/*.mjs test/*.mjs test/fixtures/*.mjs; do
  node --check "$file"
done
python3 -m py_compile server/*.py vendor/portside/scripts/*.py
sh -n scripts/*.sh
printf '%s\n' "Syntax checks passed."
