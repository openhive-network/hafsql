# --- Build stage: full Deno image (has a shell) to download and cache deps ---
FROM denoland/deno:2.9.10@sha256:1a0ab94dea00a082299e85063c19ffb821ab797f3c5f7539212a866bb1ebe34c AS build

WORKDIR /app

# Cache the dependencies as a layer (the following two steps are re-run only when deps.ts is modified).
# Ideally cache deps.ts will download and compile _all_ external files used in main.ts.
COPY src/deps.ts src/deps.ts
COPY deno.json deno.lock ./
RUN deno install --entrypoint src/deps.ts

# These steps will be re-run upon each file change in your working directory:
COPY . .
# Compile the main app so that it doesn't need to be compiled each startup/entry.
RUN deno cache src/main.ts

# --- Runtime stage: distroless, no shell or package manager ---
FROM denoland/deno:distroless-2.9.10@sha256:6dbefe5a83e0a8b626acc2feb4277f93dffa5970321cb60ff42134a1b3be3e2b

WORKDIR /app
# Deno writes its code cache to DENO_DIR at runtime, so the app user owns it.
# The app itself stays root-owned: the process can't modify its own code.
COPY --from=build --chown=nonroot:nonroot /deno-dir /deno-dir
COPY --from=build /app /app
USER nonroot

# The port that your application listens to.
EXPOSE 3000

# /status is 503 until HAF and HafSQL are synced, so this is a readiness check.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
	CMD ["deno", "eval", "const r = await fetch(`http://127.0.0.1:3000${Deno.env.get('API_PREFIX') ?? ''}/status`); Deno.exit(r.ok ? 0 : 1)"]

ARG BUILD_TIME
ARG GIT_COMMIT_SHA
ARG GIT_CURRENT_BRANCH
ARG GIT_LAST_LOG_MESSAGE
ARG GIT_LAST_COMMITTER
ARG GIT_LAST_COMMIT_DATE
LABEL org.opencontainers.image.created="$BUILD_TIME"
LABEL org.opencontainers.image.url="https://hive.io/"
LABEL org.opencontainers.image.documentation="https://gitlab.com/mahdiyari/hafsql"
LABEL org.opencontainers.image.source="https://gitlab.com/mahdiyari/hafsql"
LABEL org.opencontainers.image.revision="$GIT_COMMIT_SHA"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.ref.name="HafSQL"
LABEL org.opencontainers.image.title="HafSQL Image"
LABEL org.opencontainers.image.description="Runs HafSQL application"
LABEL io.hive.image.branch="$GIT_CURRENT_BRANCH"
LABEL io.hive.image.commit.log_message="$GIT_LAST_LOG_MESSAGE"
LABEL io.hive.image.commit.author="$GIT_LAST_COMMITTER"
LABEL io.hive.image.commit.date="$GIT_LAST_COMMIT_DATE"

# tini as PID 1 forwards SIGTERM; deno as PID 1 segfaults on `docker stop` (exit 139).
ENTRYPOINT ["/tini", "--", "deno", "run", "--v8-flags=--max-old-space-size=8000", "--allow-net", "--allow-read", "--allow-env", "--allow-sys", "src/main.ts"]
