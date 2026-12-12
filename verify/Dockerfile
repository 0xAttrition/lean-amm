# The image in which solana-verify, behind the "verified" mark on Solscan and the Solana Explorer, builds
# Lean AMM from this repository and compares it with the program on chain. solana-verify drives every
# build through `cargo build-sbf`; here that command (bin/cargo) runs `make`, with the official Lean
# toolchain the repository pins (lean-toolchain), and so checks every proof before it builds.
# .github/workflows/verify-image.yml publishes it; `make verify-image` builds it locally.

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS lean
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl zstd \
 && curl -fsSL -o /lean.tar.zst https://github.com/leanprover/lean4/releases/download/v4.36.0/lean-4.36.0-linux.tar.zst \
 && echo "2b7ab1ed8b92d2e6abfaf41344823b510064dbc9c0260cac73eb496ab2dea6eb  /lean.tar.zst" | sha256sum -c - \
 && mkdir -p /opt/lean && tar --zstd -xf /lean.tar.zst -C /opt/lean --strip-components=1 && rm /lean.tar.zst

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git make \
 && rm -rf /var/lib/apt/lists/*
COPY --from=lean /opt/lean /opt/lean
COPY bin/ /usr/local/bin/
ENV PATH=/opt/lean/bin:$PATH
LABEL org.opencontainers.image.source=https://github.com/Lean-Client/lean-amm
LABEL org.opencontainers.image.description="Builds Lean AMM for solana-verify"
WORKDIR /build
