{
  lib,
  stdenvNoCC,
  stdenv,
  callPackage,
  bun,
  nodejs,
  sysctl,
  makeBinaryWrapper,
  models-dev,
  ripgrep,
  wayland,
  installShellFiles,
  versionCheckHook,
  writableTmpDirAsHomeHook,
  node_modules ? callPackage ./node_modules.nix { },
}:
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "openplan";
  inherit (node_modules) version src;
  inherit node_modules;

  nativeBuildInputs = [
    bun
    nodejs # for patchShebangs node_modules
    installShellFiles
    makeBinaryWrapper
    models-dev
    writableTmpDirAsHomeHook
  ];

  postPatch = ''
    # NOTE: Relax Bun version check to be a warning instead of an error
    substituteInPlace packages/script/src/index.ts \
      --replace-fail 'throw new Error(`This script requires bun@''${expectedBunVersionRange}' \
                     'console.warn(`Warning: This script requires bun@''${expectedBunVersionRange}'
  '';

  configurePhase = ''
    runHook preConfigure

    cp -R ${finalAttrs.node_modules}/. .
    patchShebangs node_modules
    patchShebangs packages/*/node_modules

    runHook postConfigure
  '';

  env.MODELS_DEV_API_JSON = "${models-dev}/dist/_api.json";
  env.OPENPLAN_DISABLE_MODELS_FETCH = true;
  env.OPENPLAN_VERSION = finalAttrs.version;
  env.OPENPLAN_CHANNEL = "prod";
  env.NODE_OPTIONS = "--max-old-space-size=4096";

  buildPhase = ''
    runHook preBuild

    cd ./packages/cli
    # Headless CLI build until a dedicated Nix derivation builds packages/desktop/apps/web.
    bun --bun ./script/build.ts --single --skip-install --skip-ripgrep --skip-web-ui

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    install -Dm755 dist/cli-*/bin/openplan $out/bin/openplan

    # OpenTUI dlopens Wayland for clipboard images.
    wrapProgram $out/bin/openplan \
      --prefix PATH : ${
        lib.makeBinPath (
          [
            ripgrep
          ]
          # bun runs sysctl to detect if running on rosetta2
          ++ lib.optional stdenvNoCC.hostPlatform.isDarwin sysctl
        )
      } ${lib.optionalString stdenvNoCC.hostPlatform.isLinux ''
        --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath [ wayland stdenv.cc.cc ]}
      ''}

    ln -s openplan $out/bin/openplan2

    runHook postInstall
  '';

  postInstall = lib.optionalString (stdenvNoCC.buildPlatform.canExecute stdenvNoCC.hostPlatform) ''
    # v2 dropped the `completion` subcommand; --completions is the global flag.
    # --completions also accepts sh, which emits the same script as bash.
    # staged to files, substitute below rejects anything that is not a regular file
    $out/bin/openplan --completions bash > openplan.bash
    $out/bin/openplan --completions zsh > _openplan
    $out/bin/openplan --completions fish > openplan.fish

    installShellCompletion --cmd openplan \
      --bash openplan.bash \
      --fish openplan.fish \
      --zsh _openplan

    # OPENPLAN_CLI_NAME is a build-time define, so the openplan2 copies are
    # renamed rather than regenerated. --replace-fail is a global literal
    # substitution, so any lowercase openplan that later appears in a
    # description or help text ships as openplan2 in the openplan2 copy.
    substitute openplan.bash openplan2.bash --replace-fail openplan openplan2
    substitute _openplan _openplan2 --replace-fail openplan openplan2
    substitute openplan.fish openplan2.fish --replace-fail openplan openplan2

    installShellCompletion --cmd openplan2 \
      --bash openplan2.bash \
      --fish openplan2.fish \
      --zsh _openplan2
  '';

  nativeInstallCheckInputs = [
    versionCheckHook
    writableTmpDirAsHomeHook
  ];
  doInstallCheck = true;
  versionCheckKeepEnvironment = [ "HOME" "OPENPLAN_DISABLE_MODELS_FETCH" ];
  versionCheckProgramArg = "--version";

  passthru = {
    env = finalAttrs.env;
  };

  meta = {
    description = "The open source coding agent";
    homepage = "https://openplan.ai";
    license = lib.licenses.mit;
    mainProgram = "openplan";
    inherit (node_modules.meta) platforms;
  };
})
