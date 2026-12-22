# Brain Town API: static Go binary on scratch. Build context is ./backend.
FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
# The build cache survives between builds, so a source change recompiles only the packages it touches.
RUN --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/braintown ./cmd/braintown && mkdir -p /out/data

FROM scratch
# CA bundle: the feed puller fetches https feeds (site, Animora); scratch has none.
# The golang image already ships it.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/braintown /braintown
# A new volume mounted here takes this owner.
COPY --from=build --chown=65534:65534 --chmod=700 /out/data /data
USER 65534:65534
EXPOSE 8081
ENTRYPOINT ["/braintown"]
