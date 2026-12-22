FROM oven/bun:1 AS dependencies

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM oven/bun:1 AS build

WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY . .
# The version shown in the workbench. Open tabs offer a reload when it changes.
ARG DATASETUI_RELEASE=""
ARG DATASETUI_COMMIT=""
RUN bun run build

FROM oven/bun:1 AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000

COPY --from=build /app ./

EXPOSE 3000

CMD ["bun", "start"]
