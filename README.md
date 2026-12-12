# nirvana

A control plane and a workspace provider that drive existing coding agents (through the Claude Agent SDK and
the Pi SDK) on machines the owner controls. State is kept in SQLite and managed with Drizzle.

Status: early design. See [docs/design/v0.md](docs/design/v0.md).

## Development

Requires Bun.

```sh
bun install
bun test
```
