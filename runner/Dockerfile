# エージェントを動かすコンテナ。人が `docker build -t agentflow-agent runner/` で作る。
# Claude Code の版は固定する（28）。上げるときは人が版を変えて作り直す。
FROM node:22-slim
ARG CLAUDE_CODE_VERSION
RUN test -n "$CLAUDE_CODE_VERSION" || (echo "--build-arg CLAUDE_CODE_VERSION=<版> を指定する" && exit 1)
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates ripgrep jq \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --ignore-scripts "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && node "$(npm root -g)/@anthropic-ai/claude-code/install.cjs" \
 && claude --version \
 && npm cache clean --force
# 新しい版は install スクリプトで本体を取ってくる。スクリプトは止めたまま、このパッケージの1つだけを動かす

# proof の条件（Lean の証明）を使うときだけ、Lean を入れる。版は Lean のリポジトリの lean-toolchain と同じものにする
# （例: leanprover/lean4:v4.15.0）。コンテナはネットワークに出られないので、版はここで固定して入れておく
ARG LEAN_TOOLCHAIN=""
ENV ELAN_HOME=/opt/elan
ENV PATH=/opt/elan/bin:$PATH
RUN if [ -n "$LEAN_TOOLCHAIN" ]; then \
      apt-get update && apt-get install -y --no-install-recommends curl \
      && curl -sSfL https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh -o /tmp/elan-init.sh \
      && sh /tmp/elan-init.sh -y --no-modify-path --default-toolchain "$LEAN_TOOLCHAIN" \
      && rm /tmp/elan-init.sh \
      && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/* \
      && chmod -R a+rX /opt/elan \
      && lean --version && lake --version; \
    fi
COPY run-agent.sh /usr/local/bin/run-agent
RUN chmod 755 /usr/local/bin/run-agent
ENTRYPOINT ["/usr/local/bin/run-agent"]
