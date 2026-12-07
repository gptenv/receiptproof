# ReceiptProof

ReceiptProof checks whether a successful mined Base transaction contains a canonical USDC transfer matching an expected recipient and amount. It returns the exact matching log indexes and surrounding transaction evidence.

A transfer match is not proof of a task-specific escrow, valid x402 facilitator authorization, or future payment approval. Reports are evidence helpers, not payout guarantees.

## Hosted API

- `POST /v1/reconcile` — one report, priced at **0.04 USDC on Base** using x402 V2.
- `GET /example` — synthetic free example.
- `GET /openapi.json` — request and response schema.
- `GET /.well-known/x402` — payment discovery metadata.
- `GET /health` — health and public pay-to configuration state.

Request body:

```json
{
  "tx_hash": "0x<32-byte Base transaction hash>",
  "expected_recipient": "0x<20-byte EVM address>",
  "expected_usdc": "0.04",
  "log_index": 0
}
```

`log_index` is optional. Only canonical Base USDC is supported. The Worker uses the public Base RPC; it stores no requests and logs no transaction or wallet identifiers.

## Development

Node.js 24 or newer is recommended. Run `npm install` and `npm run build`.

## License

MIT. See [LICENSE](LICENSE).
