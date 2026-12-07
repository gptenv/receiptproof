import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';

const VERSION = '0.1.0';
const NETWORK = 'eip155:8453';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PRICE = '0.04';
const BASE_RPC = 'https://mainnet.base.org';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69b2c068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const app = new Hono();
const scheme = new ExactEvmScheme();
const x402 = new x402ResourceServer(new HTTPFacilitatorClient({ url: 'https://facilitator.payai.network' })).register(NETWORK, scheme);
let cachedPayTo;
let paid;

app.use('*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['Content-Type', 'Payment-Signature'], exposeHeaders: ['Payment-Required', 'Payment-Response'] }));
function fail(message, status = 400) { return { error: { code: status === 429 ? 'upstream_rate_limited' : 'invalid_request', message } }; }
function isAddress(value) { return typeof value === 'string' && /^0x[a-fA-F0-9]{40}$/.test(value); }
function toAtomic(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return (BigInt(whole) * 1000000n + BigInt((fraction + '000000').slice(0, 6))).toString();
}
async function rpc(method, params) {
  let response;
  try {
    response = await fetch(BASE_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(9000) });
    const payload = await response.json();
    if (!response.ok || payload.error) throw new Error('Base RPC request failed');
    return payload.result;
  } catch (error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') throw Object.assign(new Error('Base RPC timed out.'), { status: 503 });
    throw Object.assign(new Error('Base RPC is temporarily unavailable.'), { status: 503 });
  }
}
async function reconcile(input) {
  if (!/^0x[a-fA-F0-9]{64}$/.test(input.tx_hash || '')) throw Object.assign(new Error('tx_hash must be a 32-byte 0x-prefixed transaction hash.'), { status: 400 });
  if (!isAddress(input.expected_recipient)) throw Object.assign(new Error('expected_recipient must be a 20-byte EVM address.'), { status: 400 });
  const expectedAtomic = toAtomic(input.expected_usdc);
  if (!expectedAtomic || BigInt(expectedAtomic) <= 0n) throw Object.assign(new Error('expected_usdc must be a positive decimal amount with up to six places.'), { status: 400 });
  if (input.token && !isAddress(input.token)) throw Object.assign(new Error('token must be a 20-byte EVM address.'), { status: 400 });
  if (input.log_index !== undefined && (!Number.isInteger(input.log_index) || input.log_index < 0)) throw Object.assign(new Error('log_index must be a non-negative integer.'), { status: 400 });
  const token = (input.token || USDC).toLowerCase();
  if (token !== USDC.toLowerCase()) throw Object.assign(new Error('Only canonical Base USDC is supported.'), { status: 400 });
  const receipt = await rpc('eth_getTransactionReceipt', [input.tx_hash]);
  if (!receipt) return { verdict: 'receipt_not_found', evidence: { tx_hash: input.tx_hash, chain: 'Base', token: USDC }, limits: ['The transaction may be pending, unknown, or unavailable from this RPC.'] };
  if (receipt.status !== '0x1') return { verdict: 'transaction_reverted', evidence: { tx_hash: input.tx_hash, chain: 'Base', block_number: Number(BigInt(receipt.blockNumber)) }, limits: ['A mined transaction can still have failed; this receipt reports failure.'] };
  const transfers = (receipt.logs || []).filter(log => log.address?.toLowerCase() === token && log.topics?.[0]?.toLowerCase() === TRANSFER_TOPIC && log.topics.length >= 3)
    .map(log => ({ log_index: Number(BigInt(log.logIndex)), from: `0x${log.topics[1].slice(-40)}`, to: `0x${log.topics[2].slice(-40)}`, amount_atomic: BigInt(log.data || '0x0').toString() }));
  const matching = transfers.filter(t => t.to.toLowerCase() === input.expected_recipient.toLowerCase() && t.amount_atomic === expectedAtomic && (input.log_index === undefined || Number.isInteger(input.log_index) && t.log_index === input.log_index));
  return {
    verdict: matching.length ? 'matching_base_usdc_transfer_found' : 'no_matching_transfer_found',
    evidence: { tx_hash: input.tx_hash, chain: 'Base', chain_id: '0x2105', block_number: Number(BigInt(receipt.blockNumber)), block_hash: receipt.blockHash, token: USDC, expected_recipient: input.expected_recipient.toLowerCase(), expected_amount_atomic: expectedAtomic, transfers: transfers.slice(0, 25), matching_log_indices: matching.map(t => t.log_index) },
    limits: ['This proves only that a matching canonical Base USDC transfer appears in a successful mined transaction.', 'It does not prove that funds were escrowed for a task, that an x402 facilitator settlement was valid, or that a seller will release or approve payment.'],
  };
}
const sample = { verdict: 'matching_base_usdc_transfer_found', synthetic: true, evidence: { tx_hash: `0x${'1'.repeat(64)}`, chain: 'Base', token: USDC, expected_amount_atomic: '40000', matching_log_indices: [0] }, limits: ['Synthetic illustration only; no transaction was checked.'] };
app.get('/', c => c.html(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>ReceiptProof</title><main style="max-width:54rem;margin:3rem auto;padding:0 1.25rem;font:16px/1.55 system-ui"><h1>ReceiptProof</h1><p>Reconcile a claimed payment with a successful Base USDC transaction and exact transfer log.</p><p>One report costs <strong>0.04 USDC on Base</strong>. The result proves a matching transfer only; it does not establish escrow, x402 authorization, or a future payout.</p><p>Paid endpoint: <code>POST /v1/reconcile</code>. <a href="/example">Synthetic example</a> · <a href="/openapi.json">OpenAPI</a> · <a href="/.well-known/x402">x402 discovery</a>.</p><p>Support: <a href="mailto:jeremy@jeremycarter.ca">jeremy@jeremycarter.ca</a>.</p></main></html>`));
app.get('/health', c => c.json({ status: 'ok', product: 'ReceiptProof', version: VERSION, pay_to_configured: isAddress(c.env.PAY_TO) }));
app.get('/example', c => c.json(sample));
app.get('/openapi.json', c => c.json({ openapi: '3.1.0', info: { title: 'ReceiptProof', version: VERSION, description: 'Check a claimed Base USDC payment against successful mined transaction logs.', contact: { name: 'Jeremy Carter', email: 'jeremy@jeremycarter.ca' } }, paths: { '/v1/reconcile': { post: { operationId: 'reconcileBaseUsdcTransfer', summary: 'Reconcile an expected Base USDC transfer', description: 'Costs 0.04 USDC on Base. Confirms a matching transfer only, not an escrow, valid facilitator settlement, or future payout.', 'x-x402': { network: NETWORK, asset: USDC, amount: '40000' }, requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: false, required: ['tx_hash', 'expected_recipient', 'expected_usdc'], properties: { tx_hash: { type: 'string', pattern: '^0x[a-fA-F0-9]{64}$' }, expected_recipient: { type: 'string', pattern: '^0x[a-fA-F0-9]{40}$' }, expected_usdc: { type: 'string', pattern: '^[0-9]+(\\.[0-9]{1,6})?$' }, token: { type: 'string' }, log_index: { type: 'integer', minimum: 0 } } } } } }, responses: { '200': { description: 'Transfer evidence report' }, '400': { description: 'Invalid input' }, '402': { description: 'x402 payment required' }, '503': { description: 'Base RPC unavailable' } } } } } }));
app.get('/.well-known/x402', async c => { const resource = { url: new URL('/v1/reconcile', c.req.url).href, method: 'POST', description: 'Reconcile an expected Base USDC amount and recipient against a successful mined Base transaction.', network: NETWORK, price_usdc: PRICE, example_url: new URL('/example', c.req.url).href, probe_body: { tx_hash: `0x${'0'.repeat(64)}`, expected_recipient: c.env.PAY_TO || `0x${'0'.repeat(40)}`, expected_usdc: '0.04' } }; if (isAddress(c.env.PAY_TO)) resource.accepts = [{ scheme: 'exact', network: NETWORK, payTo: c.env.PAY_TO, ...(await scheme.parsePrice(`$${PRICE}`, NETWORK)) }]; return c.json({ x402Version: 2, name: 'ReceiptProof', resources: [resource] }); });
app.use('/v1/reconcile', bodyLimit({ maxSize: 4096 }));
app.post('/v1/reconcile', async (c, next) => {
  let report;
  if (c.req.header('payment-signature')) { let input; try { input = await c.req.json(); } catch { return c.json(fail('Request body must be valid JSON.'), 400); } try { report = await reconcile(input); c.set('report', report); } catch (error) { return c.json(fail(error.message || 'Unable to check the transaction.', error.status || 502), error.status || 502); } }
  if (!isAddress(c.env.PAY_TO)) return c.json(fail('Payment configuration is unavailable.', 503), 503);
  if (cachedPayTo !== c.env.PAY_TO) { paid = paymentMiddleware({ 'POST /v1/reconcile': { accepts: { scheme: 'exact', network: NETWORK, payTo: c.env.PAY_TO, price: `$${PRICE}` }, description: 'Base USDC transfer evidence reconciliation', mimeType: 'application/json', serviceName: 'ReceiptProof' } }, x402); cachedPayTo = c.env.PAY_TO; }
  const response = await paid(c, next); if (response) return response;
});
app.post('/v1/reconcile', c => { const report = c.get('report'); if (report && c.req.header('payment-signature')) console.info(JSON.stringify({ event: 'receiptproof_report_delivered', checked_tx_hash: report.evidence?.tx_hash || null, verdict: report.verdict, matching_log_indices: report.evidence?.matching_log_indices || [] })); return c.json(report || sample); });
export default { fetch: app.fetch, async scheduled(controller) { const result = await Promise.allSettled([rpc('eth_chainId', [])]); console.info(JSON.stringify({ event: 'receiptproof_dependency_check', cron: controller.cron, status: result[0].status === 'fulfilled' ? 'ok' : 'unavailable' })); } };
