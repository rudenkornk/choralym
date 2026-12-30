{
  lib,
  runCommand,
  importNpmLock,
  nodejs,
  gitMinimal,
}:
let
  manifest = lib.importJSON ../package.json;
  lock = lib.importJSON ../package-lock.json;
  runtime = removeAttrs manifest [
    "devDependencies"
    "scripts"
  ];
  modules = importNpmLock.buildNodeModules {
    inherit nodejs;
    package = runtime;
    packageLock = lock // {
      packages = (lib.filterAttrs (_: dep: !(dep.dev or false)) lock.packages) // {
        "" = runtime;
      };
    };
  };
in
runCommand "choralym-${manifest.version}"
  {
    nativeBuildInputs = [
      nodejs
      gitMinimal
    ];
  }
  ''
    cp -r ${../src} src
    cp -r ${../test} test
    cp -r ${../examples} examples
    cp ${modules}/package.json .
    ln -s ${modules}/node_modules node_modules
    node --test test/*.test.ts
    mkdir "$out"
    cp -r src package.json node_modules "$out/"
  ''
