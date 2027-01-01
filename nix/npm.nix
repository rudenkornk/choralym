{
  lib,
  runCommand,
  importNpmLock,
  nodejs,
  integrationTools,
}:
let
  manifest = lib.importJSON ../package.json;
  lock = lib.importJSON ../package-lock.json;
  inherit (manifest) name;
  version =
    assert lib.assertMsg (
      builtins.match "0\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)" manifest.version != null
    ) "Choralym releases must use a stable 0.x.y version";
    assert lib.assertMsg (
      manifest.version == lock.version && manifest.version == lock.packages."".version
    ) "Update package-lock.json to match the package.json version";
    manifest.version;
  filename = "${name}-${version}.tgz";
  tarball = runCommand filename { nativeBuildInputs = [ nodejs ]; } ''
    export HOME="$TMPDIR"
    cp ${../package.json} package.json
    cp ${../LICENSE} LICENSE
    cp ${../README.md} README.md
    cp -r ${../src} src
    npm pack --offline --ignore-scripts
    tar -xzf ${filename}
    diff -r src package/src
    cmp package.json package/package.json
    cmp LICENSE package/LICENSE
    cmp README.md package/README.md
    mv ${filename} "$out"
  '';

  # Install the archive as a consumer dependency, with transitive packages from the locked Nix inputs.
  consumer = {
    name = "choralym-consumer";
    dependencies.${name} = "file:${tarball}";
  };
  sources = importNpmLock {
    package = consumer;
    packageLock = {
      inherit (lock) lockfileVersion;
      packages = (lib.filterAttrs (_: dep: !(dep.dev or false)) lock.packages) // {
        "" = consumer;
        "node_modules/${name}" = { inherit (manifest) version dependencies; };
      };
    };
    packageSourceOverrides."node_modules/${name}" = tarball;
  };
in
{
  inherit tarball;
  check = runCommand "choralym-npm-check" { nativeBuildInputs = integrationTools; } ''
    export HOME="$TMPDIR"
    cp ${sources}/package*.json .
    npm ci --offline --omit=dev --ignore-scripts --no-audit --no-fund
    export WORKFLOW_PLUGIN="$PWD/node_modules/${name}"
    node --test --test-name-pattern='^(global|managed|worktrees)$' ${../test/integration}/test.ts
    touch "$out"
  '';
}
