# Stage 1: Builder - Build standalone executable from source
FROM oven/bun:1.5 AS builder

# Install system dependencies
RUN apt-get update && \
	apt-get install -y git ca-certificates && \
	rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy lockfile and package.json files first for caching
COPY package.json bun.lock ./
COPY packages/core/package.json ./packages/core/
COPY apps/worker/package.json ./apps/worker/

# Install all dependencies (skip scripts - lefthook needs .git)
RUN bun install --frozen-lockfile --ignore-scripts

# Copy source code
COPY packages/ ./packages/
COPY apps/ ./apps/
COPY biome.json tsconfig.json ./

# Build standalone AOT executable (Bun 1.5 `bun build --compile --aot`)
RUN bun run build

# Verify executable was created
RUN ls -la apps/worker/dist/robochi-worker

# Stage 2: Production - Only the standalone binary
FROM debian:bookworm-slim

# Install base dependencies
RUN apt-get update && \
	apt-get install -y --no-install-recommends \
		git \
		ca-certificates \
		curl \
		wget \
		unzip \
		build-essential \
		default-jdk-headless && \
	rm -rf /var/lib/apt/lists/*

# Install Bun runtime
RUN curl -fsSL https://bun.sh/install | bash -s "bun-v1.5.0" && \
	ln -s /root/.bun/bin/bun /usr/local/bin/bun

# Install the Claude Code CLI (the agent harness used by the worker)
RUN bun add -g @anthropic-ai/claude-code && \
	ln -sf /root/.bun/bin/claude /usr/local/bin/claude && \
	claude --version

# Install Go for the image architecture
RUN GO_ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/') && \
	wget "https://go.dev/dl/go1.26.5.linux-${GO_ARCH}.tar.gz" && \
	tar -C /usr/local -xzf "go1.26.5.linux-${GO_ARCH}.tar.gz" && \
	rm "go1.26.5.linux-${GO_ARCH}.tar.gz"
ENV PATH="/usr/local/go/bin:${PATH}"

# Debian's default JDK tracks the current supported OpenJDK release.
ENV JAVA_HOME="/usr/lib/jvm/default-java"
ENV PATH="${JAVA_HOME}/bin:${PATH}"

WORKDIR /app

# Copy only the standalone executable
COPY --from=builder /app/apps/worker/dist/robochi-worker ./robochi-worker
RUN chmod +x ./robochi-worker

# Copy entrypoint script that clones repo at runtime if missing
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["/app/robochi-worker"]
