# Choralym

Choralym is a server and terminal plugin for OpenCode. Use the Nix flake from the repository root.

## Development

- Enter `nix develop` or use `.envrc`. Nix links the development dependencies into `node_modules`.
- Keep `package.json` and `package-lock.json` in sync. The runtime package excludes development dependencies.
- Add new files to the Git index before using flake apps. Formatters and several linters use the tracked file list.
- Keep server and TUI entry points in `src/index.ts` and `src/tui.ts`. Update both sides of any RPC contract change in `src/rpc.ts`.
- Keep VCS commands inside executable worktree drivers. Workflow nodes decide when to commit or integrate revisions.
- Document user-visible changes in `README.md`. Keep the bundled definitions under `examples/.opencode/choralym/workflows/` runnable.

## Validation

Run `nix run .#format`, `nix run .#lint` and `nix flake check` before finishing changes.
Use `nix run .#test` and `nix run .#integration` for targeted checks during development.
The integration suite uses a scripted provider in an isolated home and network.
Only run the live subscription probe in `probe/` when explicitly requested.
