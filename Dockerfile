# syntax=docker/dockerfile:1
#
# OpenCode Router — production image (Rust).
#
# Two stages keep the runtime layer free of build tooling and Node:
#   builder  → pinned Rust toolchain + wasm32 target, Trunk, Tailwind standalone; builds
#              the release binaries and the static dashboard (web/dist)
#   runtime  → slim Debian with CA certs, non-root uid 1000, /data volume, port 20125

# Base images are pinned to multi-arch index digests so a retagged upstream image
# cannot silently change what ships. Update the digest together with the SHA-256
# constants below (also mirrored in the workflow env) when upgrading.
# --------------------------------------------------------------------------- builder
FROM rust:1-bookworm@sha256:2c873f08f668851095c2df73442a1a3097ba696d5a3ad46b05b52b69cf6b2e19 AS builder
WORKDIR /app

ARG TARGETARCH
ARG TAILWIND_VERSION=v4.1.14
ARG TRUNK_VERSION=v0.22.3
ARG WASM_BINDGEN_VERSION=0.2.131

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# The pinned toolchain and wasm32 target come from rust-toolchain.toml.
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN rustup show \
 && rustup target add wasm32-unknown-unknown

# Pinned Tailwind standalone CLI (no Node). The asset name follows TARGETARCH so the
# same Dockerfile builds linux/amd64 and linux/arm64; the download must match the
# release's published SHA-256 before it is installed.
RUN case "$TARGETARCH" in \
      amd64) TAILWIND_ARCH=x64; TAILWIND_SHA256=bc34c301b080b6e6b98ed24118419833f966f6f347e556945d6557d36a44a56e ;; \
      arm64) TAILWIND_ARCH=arm64; TAILWIND_SHA256=314941f5f6e143e74e740c587ad1fbaaede5462572dd330bbe0937e611e966db ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/tailwindlabs/tailwindcss/releases/download/${TAILWIND_VERSION}/tailwindcss-linux-${TAILWIND_ARCH}" -o /usr/local/bin/tailwindcss \
 && echo "${TAILWIND_SHA256}  /usr/local/bin/tailwindcss" | sha256sum -c - \
 && chmod +x /usr/local/bin/tailwindcss

# Prebuilt Trunk (per target arch) keeps the arm64 build from compiling Trunk under QEMU.
RUN case "$TARGETARCH" in \
      amd64) TRUNK_ARCH=x86_64; TRUNK_SHA256=8c2ace46d7aac385096fee7e6905047a6b449b7917031f2b91e9a1caf437b827 ;; \
      arm64) TRUNK_ARCH=aarch64; TRUNK_SHA256=019e6cf750622bdf6c3e56da1d0913ac63cf0a303a532aa46ad9d61c1b9252a0 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/trunk-rs/trunk/releases/download/${TRUNK_VERSION}/trunk-${TRUNK_ARCH}-unknown-linux-musl.tar.gz" -o /tmp/trunk.tar.gz \
 && echo "${TRUNK_SHA256}  /tmp/trunk.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/trunk.tar.gz -C /usr/local/bin trunk \
 && chmod +x /usr/local/bin/trunk \
 && rm /tmp/trunk.tar.gz

# Trunk 0.22.3 downloads the glibc aarch64 wasm-bindgen build, which needs GLIBC_2.38 and
# cannot run on bookworm (2.36). Install the pinned musl build on PATH so Trunk uses it
# on every architecture; the version must match the wasm-bindgen entry in Cargo.lock.
RUN case "$TARGETARCH" in \
      amd64) WB_ARCH=x86_64; WB_SHA256=98086fb6ceb07d67906c476c7d1ea86fa1a0c6b8ccf5d1023acdaf7088fec862 ;; \
      arm64) WB_ARCH=aarch64; WB_SHA256=7fee020e871fe4dc66dbda572e7a12f3d7d8178e026f7f287802d0c44daf5b42 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/rustwasm/wasm-bindgen/releases/download/${WASM_BINDGEN_VERSION}/wasm-bindgen-${WASM_BINDGEN_VERSION}-${WB_ARCH}-unknown-linux-musl.tar.gz" -o /tmp/wasm-bindgen.tar.gz \
 && echo "${WB_SHA256}  /tmp/wasm-bindgen.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/wasm-bindgen.tar.gz -C /usr/local/bin --strip-components=1 \
      "wasm-bindgen-${WASM_BINDGEN_VERSION}-${WB_ARCH}-unknown-linux-musl/wasm-bindgen" \
 && chmod +x /usr/local/bin/wasm-bindgen \
 && rm /tmp/wasm-bindgen.tar.gz \
 && wasm-bindgen --version

# Matches `cargo xtask build`: release binaries, Tailwind stylesheet, then Trunk dashboard.
RUN cargo build --release --bin okr --bin okr-tools \
 && tailwindcss -i crates/okr-web/styles.css -o crates/okr-web/public/styles.css --minify \
 && trunk build --release --config crates/okr-web/Trunk.toml

# --------------------------------------------------------------------------- runtime
FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS runtime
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
