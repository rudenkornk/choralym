{
  description = "Choralym workflow orchestration for OpenCode";

  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      choralym = pkgs.callPackage ./nix/package.nix { };
      modules = pkgs.importNpmLock.buildNodeModules {
        npmRoot = ./.;
        inherit (pkgs) nodejs;
        derivationArgs.npmFlags = [ "--ignore-scripts" ];
      };
      linkModules = ''
        if [[ ! -e node_modules || -L node_modules ]]; then
          ln -sfnT ${modules}/node_modules node_modules
        fi
      '';
      integrationTools = with pkgs; [
        nodejs
        gitMinimal
        iproute2
        tmux
        opencode
      ];
      npm = pkgs.callPackage ./nix/npm.nix { inherit integrationTools; };
      formatTools = with pkgs; [
        gitMinimal
        findutils
        nixfmt
        prettier
        shfmt
        (mdformat.withPlugins (ps: [
          ps.mdformat-frontmatter
          ps.mdformat-gfm
        ]))
      ];
      lintTools = with pkgs; [
        nodejs
        gitMinimal
        findutils
        jq
        actionlint
        deadnix
        statix
        gitleaks
        typos
        shellcheck
        markdownlint-cli2
        yamllint
      ];
      integration =
        pkgs.runCommand "choralym-integration"
          {
            nativeBuildInputs = integrationTools;
            WORKFLOW_PLUGIN = choralym;
          }
          ''
            node --test ${./test/integration}/test.ts
            touch "$out"
          '';
      app = name: runtimeInputs: text: {
        type = "app";
        meta.description =
          {
            format = "Format tracked Choralym files or check formatting";
            lint = "Check types, source, configuration and Git history";
            test = "Run the offline Choralym test suite";
            integration = "Run the isolated OpenCode integration suite";
          }
          .${name};
        program = nixpkgs.lib.getExe (pkgs.writeShellApplication { inherit name runtimeInputs text; });
      };
    in
    {
      packages.${system} = {
        inherit choralym;
        default = choralym;
        npm = npm.tarball;
      };
      checks.${system} = {
        inherit choralym integration;
        npm = npm.check;
      };
      apps.${system} = {
        format = app "format" formatTools (builtins.readFile ./nix/format.sh);
        lint = app "lint" lintTools (linkModules + builtins.readFile ./nix/lint.sh);
        test = app "test" [ pkgs.nodejs pkgs.gitMinimal ] ''
          ${linkModules}
          exec node --test "$@" test/*.test.ts
        '';
        integration = app "integration" (integrationTools ++ [ pkgs.util-linux ]) ''
          ${linkModules}
          exec unshare -Urn node --test "$@" test/integration/test.ts
        '';
      };
      devShells.${system}.default = pkgs.mkShell {
        packages =
          integrationTools
          ++ formatTools
          ++ lintTools
          ++ [
            pkgs.bashInteractive
            pkgs.util-linux
          ];
        shellHook = linkModules;
      };
    };
}
