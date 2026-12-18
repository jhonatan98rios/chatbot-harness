# Bun Harness

Chat harness of the chatbot in Bun + TypeScript. Port of `../harness/` (Rust), which stays as reference.

Decisions: [docs/decisions.md](docs/decisions.md). Architecture: [docs/architecture.md](docs/architecture.md).

## Local development (LocalStack / SQS FIFO)

1. Copy `.env.example` to `.env` and adjust the variables.
2. Start LocalStack:

   ```bash
   docker compose up -d
   ```

3. Follow the startup:

   ```bash
   docker compose logs -f localstack
   ```

4. List the queues:

   ```bash
   docker compose exec localstack awslocal sqs list-queues
   ```

5. Stop LocalStack:

   ```bash
   docker compose down
   ```

The setup creates three FIFO queues, one per tenant: `harness-client-a.fifo`, `harness-client-b.fifo`, and `harness-client-c.fifo`.

## Scripts

```bash
bun install          # also installs the lefthook hooks (prepare)
bun run start        # src/index.ts (placeholder)
bun run check        # full gate: format, lint, typecheck, deps, dead code, duplication, tests + coverage
```

Individual scripts: `lint`, `format:check`, `typecheck`, `deps:check`, `dead:check`, `dup:check`, `test`, `test:coverage`. Rules and limits in [docs/quality.md](docs/quality.md).

## Status

Local infra, documentation, and the quality gate are installed and configured. The harness code is not written yet (there is only a placeholder in `src/index.ts`).
