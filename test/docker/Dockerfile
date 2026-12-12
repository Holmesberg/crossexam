# Image for the opt-in real-daemon test (npm run test:docker). It plays the part of an
# application's integration image: Node, tsx and pg under /app/node_modules. Built once per run
# from a base pinned by digest (node:22-alpine, Node 22.24.0); the two packages are pinned exactly.
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
WORKDIR /app
RUN npm install --no-audit --no-fund --save-exact tsx@4.23.15 pg@8.23.1
