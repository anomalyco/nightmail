# Build with gateway/ as the context.
FROM rust:1-bookworm@sha256:9181b56c2a21ab1d5e73cffe04fc762426d30aa7fac3c91141dd033f49a7fc8b AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
# Cargo discovers targets for every workspace member, but only builds the API.
COPY core/Cargo.toml core/
COPY core/src/lib.rs core/src/
COPY mailgw/Cargo.toml mailgw/
COPY mailgw/src/main.rs mailgw/src/
COPY api/Cargo.toml api/
COPY api/src api/src
COPY api/fixtures api/fixtures
RUN cargo build --release --locked --package nightmail-api --bin nightmail-api && strip target/release/nightmail-api

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
COPY --from=build /src/target/release/nightmail-api /nightmail-api
USER 65532:65532
ENTRYPOINT ["/nightmail-api"]
