FROM node:26.15.1-alpine

WORKDIR /app

ENV PATH="/opt/corepack/bin:${PATH}"

COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn/releases ./.yarn/releases
COPY scripts ./scripts
COPY tsconfig.json ./
COPY src ./src
COPY README.md ./README.md

RUN sh ./scripts/setup-corepack.sh /opt/corepack \
    && yarn config set supportedArchitectures.os --json '["current"]' \
    && yarn config set supportedArchitectures.cpu --json '["current"]' \
    && yarn config set supportedArchitectures.libc --json '["current"]' \
    && yarn install --immutable
RUN yarn build

ENV PORT=3000
ENV DATA_DIR=/data
ENV DATABASE_PATH=/data/reports.sqlite

VOLUME ["/data"]
EXPOSE 3000

CMD ["yarn", "start"]
