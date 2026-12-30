# syntax=docker/dockerfile:1
#
# OpenCode Router — production image (Rust).
#
# Two stages keep the runtime layer free of build tooling and Node:
#   builder  → pinned Rust toolchain + wasm32 target, Trunk, Tailwind standalone; builds
#              the release binaries and the static dashboard (web/dist)
#   runtime  → slim Debian with CA certs, non-root uid 1000, /data volume, port 20125

# --------------------------------------------------------------------------- builder
FROM rust:1-bookworm AS builder
WORKDIR /app

ARG TARGETARCH
ARG TAILWIND_VERSION=v4.1.14
ARG TRUNK_VERSION=v0.22.3

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# The pinned toolchain and wasm32 target come from rust-toolchain.toml.
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN rustup show \
 && rustup target add wasm32-unknown-unknown

# Pinned Tailwind standalone CLI (no Node). The asset name follows TARGETARCH so the
# same Dockerfile builds linux/amd64 and linux/arm64.
RUN case "$TARGETARCH" in \
      amd64) TAILWIND_ARCH=x64 ;; \
      arm64) TAILWIND_ARCH=arm64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/tailwindlabs/tailwindcss/releases/download/${TAILWIND_VERSION}/tailwindcss-linux-${TAILWIND_ARCH}" -o /usr/local/bin/tailwindcss \
 && chmod +x /usr/local/bin/tailwindcss

# Prebuilt Trunk (per target arch) keeps the arm64 build from compiling Trunk under QEMU.
RUN case "$TARGETARCH" in \
      amd64) TRUNK_ARCH=x86_64 ;; \
      arm64) TRUNK_ARCH=aarch64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/trunk-rs/trunk/releases/download/${TRUNK_VERSION}/trunk-${TRUNK_ARCH}-unknown-linux-gnu.tar.gz" -o /tmp/trunk.tar.gz \
 && tar -xzf /tmp/trunk.tar.gz -C /usr/local/bin trunk \
 && chmod +x /usr/local/bin/trunk \
 && rm /tmp/trunk.tar.gz

# Matches `cargo xtask build`: release binaries, Tailwind stylesheet, then Trunk dashboard.
RUN cargo build --release --bin okr --bin okr-tools \
 && tailwindcss -i crates/okr-web/styles.css -o crates/okr-web/public/styles.css --minify \
 && trunk build --release --config crates/okr-web/Trunk.toml

# --------------------------------------------------------------------------- runtime
FROM debian:bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=20125 \
    DATA_DIR=/data \
    WEB_DIST_DIR=/app/web/dist

# Fixed uid/gid 1000 lets an operator bind-mount a host directory with 1000:1000.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 1000 okr \
 && useradd --uid 1000 --gid 1000 --home-dir /app --shell /usr/sbin/nologin okr \
 && mkdir -p /data /app/web/dist \
 && chown 1000:1000 /data

COPY --from=builder --chown=1000:1000 /app/target/release/okr /usr/local/bin/okr
COPY --from=builder --chown=1000:1000 /app/target/release/okr-tools /usr/local/bin/okr-tools
COPY --from=builder --chown=1000:1000 /app/web/dist /app/web/dist

# Declared after the layers above so a fresh named volume mounted here inherits the
# mountpoint ownership (uid/gid 1000) and the non-root process can write the SQLite
# database, WAL files and the generated signing secret without any chown step.
VOLUME /data

USER 1000:1000

EXPOSE 20125

# The image ships no curl/wget: the healthcheck is the server's own `healthcheck`
# subcommand, which GETs http://127.0.0.1:${PORT:-20125}/health and requires 200 + status "ok".
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/usr/local/bin/okr", "healthcheck"]

CMD ["/usr/local/bin/okr"]
