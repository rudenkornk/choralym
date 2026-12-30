case "${1:-}" in
--check)
  check=(--check)
  prettier_mode=--check
  shell_mode=--diff
  ;;
"")
  check=()
  prettier_mode=--write
  shell_mode=--write
  ;;
*)
  echo "Usage: nix run .#format [--check]" >&2
  exit 2
  ;;
esac

git ls-files -z -- '*.nix' | xargs -0r nixfmt --strict --verify "${check[@]}"
git ls-files -z -- '*.md' | xargs -0r mdformat "${check[@]}"
git ls-files -z -- '*.sh' .envrc | xargs -0r shfmt -ln bash -i 2 "$shell_mode"
git ls-files -z -- '*.ts' '*.tsx' '*.mjs' '*.js' '*.json' '*.jsonc' '*.yaml' '*.yml' ':!package-lock.json' |
  xargs -0r prettier "$prettier_mode"
