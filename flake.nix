{
  # 手元で agentflow を動かすための道具をそろえる。
  #   nix develop        道具の入ったシェルに入る（direnv があれば .envrc で自動）
  #   nix build          watcher と CLI を作る（result/bin/agentflow など）
  #   nix flake check    型の確認と、DB を使わない試験を流す
  # Docker の本体（デーモン）は Nix では入れない。Docker Desktop、OrbStack、colima などを別に起こす。
  description = "agentflow-template: AI エージェントが開発を回し、人がマージするためのテンプレート";

  # github: の形だと GitHub の API を使うので、どこでも取れる git の形で持つ
  inputs.nixpkgs.url = "git+https://github.com/NixOS/nixpkgs?ref=nixos-26.11&shallow=1";

  outputs = { self, nixpkgs }:
    let
      # Intel Mac（x86_64-darwin）は nixpkgs 26.11 で外れた
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAll (pkgs:
        let
          agentflow = pkgs.buildNpmPackage {
            pname = "agentflow";
            version = "0.1.0";
            src = nixpkgs.lib.cleanSource ./.;
            nodejs = pkgs.nodejs_22;
            # package-lock.json を変えたら、この値も変える（nix build が正しい値を教えてくれる）
            npmDepsHash = "sha256-2lBmFeeamVTS5dcBMmjXvZoa2wO1YwAXE59fR+JFZ80=";
            # .npmrc と同じく、依存のスクリプトは動かさない
            npmFlags = [ "--ignore-scripts" ];
            doCheck = true;
            nativeCheckInputs = [ pkgs.git ];
            checkPhase = ''
              runHook preCheck
              export HOME=$TMPDIR
              node --test dist/test/*.test.js
              runHook postCheck
            '';
            meta.mainProgram = "agentflow";
          };
        in
        {
          inherit agentflow;
          default = agentflow;
        });

      checks = forAll (pkgs: {
        agentflow = self.packages.${pkgs.stdenv.hostPlatform.system}.agentflow;
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_22
            pkgs.git
            pkgs.jq
            pkgs.docker-client
            pkgs.docker-compose
            # psql と、scripts/test-db.sh を Docker なしで流すための Postgres（pgvector 入り）
            (pkgs.postgresql_16.withPackages (p: [ p.pgvector ]))
          ];
          shellHook = ''
            export AGENTFLOW_NIX=1
            echo "agentflow の道具: node $(node --version), git, psql, docker（デーモンは別に起こす）"
            echo "はじめての準備は README の「手元で動かす」か、Claude Code で /setup"
          '';
        };
      });

      formatter = forAll (pkgs: pkgs.nixpkgs-fmt);
    };
}
