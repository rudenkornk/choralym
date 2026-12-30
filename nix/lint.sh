node_modules/.bin/tsc --noEmit
node_modules/.bin/eslint --max-warnings 0 .
git ls-files -z -- '*.yaml' '*.yml' | xargs -0r yamllint --strict
git ls-files -z -- '*.json' flake.lock | xargs -0r -n1 jq empty
git ls-files -z -- '*.sh' .envrc | xargs -0r shellcheck -s bash
git ls-files -z -- '*.nix' | xargs -0r deadnix --fail
statix check
markdownlint-cli2
if [[ -d .github/workflows ]]; then
  actionlint
fi
typos --hidden --exclude .git --exclude .direnv
gitleaks dir --redact .
if [[ $(git rev-parse --is-shallow-repository) == true ]]; then
  echo "Full history required. Run git fetch --unshallow." >&2
  exit 1
fi
gitleaks git --redact --log-opts=--all .
