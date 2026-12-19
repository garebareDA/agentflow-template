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
COPY run-agent.sh /usr/local/bin/run-agent
RUN chmod 755 /usr/local/bin/run-agent
ENTRYPOINT ["/usr/local/bin/run-agent"]
