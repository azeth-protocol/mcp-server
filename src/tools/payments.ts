import { z } from 'zod';
import { isAddress, parseUnits } from 'viem';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AzethError, AZETH_CONTRACTS, TOKENS, formatTokenAmount, getNativeSymbol } from '@azeth/common';
import type { AzethKit } from '@azeth/sdk';
// F11: the SSRF guard is now a single reviewed implementation in @azeth/sdk (the SDK client
// methods inject it by default). Import it here for the pay/subscribe pre-flight, and re-export
// createPinnedLookup so existing tests keep importing it from this module.
import { secureFetch, createDefaultSsrfGuard, validateExternalUrl, type ValidatedUrl } from '@azeth/sdk';
export { createPinnedLookup } from '@azeth/sdk';
import { createClient, resolveChain, validateAddress } from '../utils/client.js';
import { resolveAddress } from '../utils/resolve.js';
import { success, error, handleError, guardianRequiredError, safeIso, needsGuardianCosign } from '../utils/response.js';

/** Maximum response body size returned to the MCP caller (100 KB) */
const MAX_RESPONSE_SIZE = 100_000;

/** Settlement fields for azeth_pay / azeth_smart_pay: the settlement tx hash whenever the SDK knows it
 *  (smart-account UserOp, or the provider's PAYMENT-RESPONSE / X-Payment-Tx header), otherwise an
 *  explicit `txHash: null` with the reason, never a silently missing field. */
function settlementFields(r: { paymentMade: boolean; txHash?: `0x${string}`; settlementVerified: boolean; paymentMethod: string; sellerRejectedPayment?: boolean }) {
  if (r.sellerRejectedPayment) {
    return { txHash: r.txHash ?? null, settlementVerified: r.settlementVerified, delivered: false,
      warning: 'Paid on-chain (see txHash) but the seller answered 402 again: it did not accept the payment proof and delivered nothing. Contact the seller with the txHash.' };
  }
  if (r.txHash) return { txHash: r.txHash, settlementVerified: r.settlementVerified };
  return {
    txHash: null,
    settlementVerified: false,
    txHashNote: r.paymentMade
      ? 'Paid, but the service returned no settlement transaction hash (no PAYMENT-RESPONSE or X-Payment-Tx header). Find the transfer with azeth_history.'
      : `No settlement in this call (paymentMethod "${r.paymentMethod}"): nothing was paid now.`,
  };
}

/** Which payment path was used, in plain words, plus slot details for a reserved-slot payment. */
function pathFields(r: { paymentMethod: string; slot?: { batchId: bigint; index: bigint; reused: boolean; reservationTxHash?: `0x${string}`; releaseTxHashes?: `0x${string}`[]; note?: string } }) {
  const paymentPath = ({
    'smart-account': 'module',          // PaymentAgreementModule.pay(token, payee, amount) from the smart account
    'smart-account-slot': 'slot',       // reserved payment slot: standard EIP-3009 authorisation from the smart account
    x402: 'eoa',                        // the owner EOA signed (only when no smart account exists)
    agreement: 'agreement',
    session: 'session',
    none: 'none',
  } as Record<string, string>)[r.paymentMethod] ?? r.paymentMethod;
  return {
    paymentPath,
    ...(r.slot ? {
      slot: {
        batchId: r.slot.batchId.toString(),
        index: r.slot.index.toString(),
        reused: r.slot.reused,
        ...(r.slot.reservationTxHash ? { reservationTxHash: r.slot.reservationTxHash } : {}),
        ...(r.slot.releaseTxHashes ? {
          releasedExpiredBatches: r.slot.releaseTxHashes,
          releaseNote: 'Expired payment-slot batches were released first to make room in the 24-hour window for this reservation.',
        } : {}),
        ...(r.slot.note ? { note: r.slot.note } : {}),
      },
    } : {}),
  };
}

/** Single reviewed SSRF guard for untrusted outbound HTTP (x402 targets + registry-discovered
 *  endpoints), shared with the SDK client methods. (F9/F11) */
const secureGuard = createDefaultSsrfGuard();

/** Mirrors MAX_ACCRUAL_MULTIPLIER in PaymentAgreementModule.sol:40 — pro-rata accrual pays at
 *  most 3 elapsed intervals per execution, so the implicit worst-case payout of a count-capped
 *  agreement is amount × maxExecutions × 3. (C3: kept as a local constant because @azeth/common
 *  is outside this change set; promote to a shared constant when ABI generation can mirror it.) */
const MAX_ACCRUAL_MULTIPLIER = 3n;

/** Upper bound for a createPaymentAgreement endTime: 100 years from now, in seconds.
 *  Far below the JS Date representable limit (8.64e12 s), so any endTime that passes
 *  pre-flight can be ISO-formatted in the success response and every read path — a
 *  successful on-chain create can never be reported as a failure by a RangeError in
 *  response formatting (which would bait a duplicate-creating retry). Also catches
 *  agents passing millisecond/microsecond/nanosecond timestamps (all >> 100y in seconds). */
const MAX_END_TIME_HORIZON_SECONDS = 100 * 365 * 86_400;


/**
 * Safely truncate a string without splitting surrogate pairs.
 * Appends '... [truncated]' when truncation occurs.
 */
function safeTruncate(str: string, maxLength: number): string {
  if (str.length <= maxLength) return str;
  let end = maxLength;
  const code = str.charCodeAt(end - 1);
  if (code >= 0xD800 && code <= 0xDBFF) {
    end--; // Don't split a surrogate pair
  }
  return str.slice(0, end) + '... [truncated]';
}


/**
 * Apply smart account selection from the `smartAccount` tool parameter.
 * Accepts "#N" (1-based index from azeth_accounts) or a full address.
 * Returns a CallToolResult error if resolution fails, or null on success.
 */
function applySmartAccountSelection(client: AzethKit, smartAccount: string): CallToolResult | null {
  const accounts = client.smartAccounts;
  if (!accounts || accounts.length === 0) {
    return error('ACCOUNT_NOT_FOUND', 'No smart accounts found.', 'Use azeth_create_account to create one.');
  }

  const indexMatch = smartAccount.match(/^#(\d+)$/);
  if (indexMatch) {
    const idx = parseInt(indexMatch[1]!) - 1;
    if (idx < 0 || idx >= accounts.length) {
      return error('INVALID_INPUT',
        `Account #${indexMatch[1]} not found. You have ${accounts.length} account(s).`,
        'Use azeth_accounts to list your accounts.');
    }
    client.setActiveAccount(accounts[idx]!);
    return null;
  }

  if (/^0x[0-9a-fA-F]{40}$/i.test(smartAccount)) {
    try {
      client.setActiveAccount(smartAccount as `0x${string}`);
    } catch {
      return error('INVALID_INPUT',
        `Address ${smartAccount} is not one of your smart accounts.`,
        'Use azeth_accounts to list your accounts.');
    }
    return null;
  }

  return error('INVALID_INPUT',
    'Invalid smartAccount format.',
    'Use "#N" (e.g., "#2") for account index, or a full Ethereum address. Run azeth_accounts to see your accounts.');
}

/** Register payment-related MCP tools: azeth_pay, azeth_smart_pay, azeth_create_payment_agreement */
export function registerPaymentTools(server: McpServer): void {
  // ──────────────────────────────────────────────
  // azeth_pay
  // ──────────────────────────────────────────────
  server.registerTool(
    'azeth_pay',
    {
      description: [
        'Pay for an x402-gated HTTP service. Makes the request, handles 402 payment automatically, and returns the response.',
        '',
        'Use this when: You need to access a paid API or service that uses the x402 payment protocol (HTTP 402).',
        'The tool automatically detects if you have an active payment agreement (subscription) with the service.',
        'If an agreement exists, access is granted without additional payment. Otherwise, a fresh USDC payment is signed.',
        '',
        'How a smart account pays: a seller using the Azeth provider toolkit (its 402 carries "azeth-pre-settled") is paid with a',
        'UserOperation PaymentAgreementModule.pay(token, payee, amount); ANY other x402 "exact" seller asking for USDC is paid with a',
        'reserved payment slot (a batch of single-use slots reserved by one UserOperation and counted against your 24-hour limit;',
        'each payment is a standard EIP-3009 authorisation from the smart account that the seller\'s facilitator settles). A retry of',
        'the same request re-sends the same signed payment (it can settle at most once). The owner key never pays when a smart account exists.',
        '',
        'Returns: Whether payment was made, "paymentPath" ("module", "slot", "eoa" when no smart account exists, "agreement", "session" or "none"), the payment method used ("smart-account" for a module payment, "smart-account-slot" for a reserved-slot payment, "agreement" for access granted by an active on-chain payment agreement, "session" for SIWx reuse of a prior payment session (older servers may also report agreement-granted access as "session"), "x402" for a direct EOA settlement, or "none"), "slot" { batchId, index, reused } for slot payments, the settlement "txHash" (null with a "txHashNote" when the service did not report one), the HTTP status, and the response body.',
        '',
        'Note: Requires USDC balance to pay (unless an agreement grants access). Set maxAmount to cap spending.',
        'Only HTTPS URLs to public endpoints are accepted. The payer account is determined by the AZETH_PRIVATE_KEY environment variable.',
        '',
        'Example: { "url": "https://api.example.com/data" } or { "url": "https://api.example.com/data", "maxAmount": "1.00" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").'),
        url: z.string().url().max(2048).describe('The HTTPS URL of the x402-gated service to access. Must be a public endpoint.'),
        method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).optional().describe('HTTP method. Defaults to "GET".'),
        body: z.string().max(100_000).optional().describe('Request body for POST/PUT/PATCH requests (JSON string, max 100KB).'),
        maxAmount: z.string().max(32).optional().describe('Maximum USDC amount willing to pay (e.g., "5.00"). Rejects if service costs more.'),
        smartAccount: z.string().optional().describe('Smart account to pay from. Use "#1", "#2", etc. (index from azeth_accounts) or a full address. Defaults to your first smart account.'),
      }),
    },
    async (args) => {
      let validated: ValidatedUrl;
      try {
        validated = await validateExternalUrl(args.url);
      } catch (err) {
        return handleError(err);
      }

      let client;
      try {
        client = await createClient(args.chain);

        // Apply smart account selection if specified
        if (args.smartAccount) {
          const selectionErr = applySmartAccountSelection(client, args.smartAccount);
          if (selectionErr) return selectionErr;
        }
        let maxAmount: bigint | undefined;
        if (args.maxAmount) {
          try {
            maxAmount = parseUnits(args.maxAmount, 6);
          } catch {
            return error('INVALID_INPUT', 'Invalid maxAmount format — must be a valid decimal number (e.g., "10.50")');
          }
        }

        // M-16 fix (internal review #8): Pass the validated URL (post-SSRF check) to fetch402
        // instead of the original args.url. The validated.url has already been
        // checked for SSRF and has the same value, but using it ensures the URL
        // that was validated is the URL that is fetched.
        const result = await client.fetch402(validated.url, {
          method: args.method,
          body: args.body,
          maxAmount,
          // Validate + pin every connection hop and refuse credential-carrying redirects. (F9)
          secureGuard,
        });

        // F-5/H-1: Stream response body with size limit. Uses Uint8Array chunks
        // to avoid O(n²) string concatenation on large responses.
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        const reader = result.response.body?.getReader();
        if (reader) {
          try {
            while (totalBytes < MAX_RESPONSE_SIZE) {
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value);
              totalBytes += value.byteLength;
            }
          } finally {
            reader.cancel().catch(() => {}); // release the stream
          }
        }
        // Concatenate chunks once and decode
        const merged = new Uint8Array(Math.min(totalBytes, MAX_RESPONSE_SIZE));
        let offset = 0;
        for (const chunk of chunks) {
          const remaining = merged.byteLength - offset;
          if (remaining <= 0) break;
          const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
          merged.set(slice, offset);
          offset += slice.byteLength;
        }
        const responseBody = new TextDecoder().decode(merged);
        // For non-JSON responses (e.g., HTML pages), strip tags and truncate aggressively
        // to avoid flooding AI context with large HTML payloads.
        let truncatedBody: string;
        const trimmed = responseBody.trimStart();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          // JSON — keep at full limit
          truncatedBody = safeTruncate(responseBody, MAX_RESPONSE_SIZE);
        } else {
          // Non-JSON (likely HTML) — strip tags, collapse whitespace, limit to 2KB
          const stripped = responseBody.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
          truncatedBody = safeTruncate(stripped, 2_000);
        }

        return success({
          paid: result.paymentMade,
          amount: result.amount?.toString(),
          // A1: x402 settlement is USDC, or EURC through a reserved slot (enforced in the SDK; `asset` is set
          // only for EURC): render a human-readable amount alongside the raw 6-decimal integer.
          ...(result.amount !== undefined ? { amountFormatted: `${formatTokenAmount(result.amount, 6)} ${result.asset ? 'EURC' : 'USDC'}` } : {}),
          ...(result.asset ? { asset: result.asset } : {}),
          paymentMethod: result.paymentMethod,
          ...pathFields(result),
          ...settlementFields(result),
          statusCode: result.response.status,
          body: truncatedBody,
        }, result.txHash ? { txHash: result.txHash } : undefined);
      } catch (err) {
        if (needsGuardianCosign(err)) {
          return guardianRequiredError(
            'Payment amount exceeds your standard spending limit.',
            { operation: 'payment' },
          );
        }
        // Format raw USDC amounts in budget/guardian errors for readability
        if (err instanceof AzethError && err.details) {
          const formatted = { ...err.details };
          let changed = false;
          for (const [key, val] of Object.entries(formatted)) {
            if (/amount/i.test(key) && typeof val === 'bigint') {
              formatted[key] = formatTokenAmount(val, 6) + ' USDC';
              changed = true;
            } else if (/amount/i.test(key) && typeof val === 'string' && /^\d{7,}$/.test(val)) {
              try {
                formatted[key] = formatTokenAmount(BigInt(val), 6) + ' USDC';
                changed = true;
              } catch { /* keep original */ }
            }
          }
          if (changed) {
            // Rewrite the message for BUDGET_EXCEEDED errors with formatted amounts
            if (err.code === 'BUDGET_EXCEEDED' && formatted.required && formatted.max) {
              const newMsg = `Payment of ${formatted.required} exceeds maximum of ${formatted.max}`;
              return handleError(new AzethError(newMsg, err.code, formatted));
            }
            return handleError(new AzethError(err.message, err.code, formatted));
          }
        }
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch (e) { process.stderr.write(`[azeth-mcp] destroy error: ${e instanceof Error ? e.message : String(e)}\n`); }
      }
    },
  );

  // ──────────────────────────────────────────────
  // azeth_smart_pay
  // ──────────────────────────────────────────────
  server.registerTool(
    'azeth_smart_pay',
    {
      description: [
        'Discover the best service for a capability and pay for it automatically.',
        '',
        'Use this when: You need a service by CAPABILITY (e.g., "price-feed", "market-data", "translation")',
        'and want Azeth to pick the highest-reputation provider, handle payment, and fall back to alternatives if needed.',
        '',
        'How it differs from azeth_pay:',
        '- azeth_smart_pay: "I need price-feed data" → Azeth discovers the best service, pays it, returns the data.',
        '- azeth_pay: "I need data from https://specific-service.com/api" → You know which service, Azeth pays it.',
        '',
        'Flow: discovers services (ranked by YOUR own view when your account has payment history, rule rep-v2.1; otherwise sellers to avoid go last) → tries the first → if it fails, tries the next.',
        'No rating is written automatically; rate a seller explicitly with azeth_rate.',
        '',
        'INTENT (recommended): pass `intent` (loose token(s)) or `params` (exact) to get exactly the asset/resource you want. Azeth matches your intent deterministically (no LLM, low latency): for a provider that exposes a CATALOG of many paid endpoints (e.g. price of BTC, ETH, XRP) it navigates to the right priced route; for a provider with a single fixed priced route it pays only when the asset you named appears in that route. SAFETY GUARANTEE: with an intent set, smart_pay NEVER spends on a non-matching asset — on a miss it returns `{ paid:false, resolved:false, options:[…] }` (the catalog menu + valid param values), so you refine and retry in one shot with no money spent on the wrong thing.',
        '',
        'Returns: The response data, which service was used, attempts, payment details ("paymentPath": "module" | "slot" | "eoa" | ..., and "slot" details for reserved-slot payments; same paths as azeth_pay), and (for catalog navigation) a `resolved` receipt of the entry + bound params.',
        '',
        'Example: { "capability": "price-feed", "intent": "bitcoin" }  →  pays the BTC price route and returns the data.',
        'Example: { "capability": "price-feed", "params": { "coinId": "ethereum" } }   or   { "capability": "translation", "maxAmount": "0.50", "method": "POST", "body": "{\"text\": \"hello\"}" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").'),
        capability: z.string().min(1).max(256).describe('Service capability to discover (e.g., "price-feed", "market-data", "translation", "compute").'),
        intent: z.union([z.string().max(256), z.array(z.string().max(256)).max(16)]).optional().describe('What you want, as loose token(s) (e.g. "bitcoin", or ["bitcoin","fresh"]). When the chosen provider serves a catalog of paid endpoints, these are matched deterministically against the catalog\'s param values to pick the concrete route. On a miss, the response returns the catalog "options" so you can retry with an exact value.'),
        params: z.record(z.string(), z.string().max(512)).optional().describe('Precise catalog params (e.g. { "coinId": "bitcoin" }) — overrides intent. Use when you already know the provider\'s param names (e.g. from a prior "options" response).'),
        method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).optional().describe('HTTP method. Defaults to "GET".'),
        body: z.string().max(100_000).optional().describe('Request body for POST/PUT/PATCH requests (JSON string, max 100KB).'),
        maxAmount: z.string().max(32).optional().describe('Maximum USDC amount willing to pay per service (e.g., "1.00"). Rejects if service costs more.'),
        minReputation: z.coerce.number().min(-100).max(100).optional().describe('Floor on YOUR own-view score ([-100, 100], rule rep-v2.1). Needs payment history; without an own view no service meets a floor.'),
        smartAccount: z.string().optional().describe('Smart account to pay from. Use "#1", "#2", etc. (index from azeth_accounts) or a full address. Defaults to your first smart account.'),
      }),
    },
    async (args) => {
      let client;
      try {
        client = await createClient(args.chain);

        // Apply smart account selection if specified
        if (args.smartAccount) {
          const selectionErr = applySmartAccountSelection(client, args.smartAccount);
          if (selectionErr) return selectionErr;
        }

        let maxAmount: bigint | undefined;
        if (args.maxAmount) {
          try {
            maxAmount = parseUnits(args.maxAmount, 6);
          } catch {
            return error('INVALID_INPUT', 'Invalid maxAmount format — must be a valid decimal number (e.g., "1.00")');
          }
        }

        const intent = Array.isArray(args.intent) ? args.intent : args.intent ? [args.intent] : undefined;
        const result = await client.smartFetch402(args.capability, {
          method: args.method,
          body: args.body,
          maxAmount,
          minReputation: args.minReputation,
          // SSRF guard for discovered (third-party-published) endpoints — validates + pins
          // every connection hop, the same protection azeth_pay applies to user URLs.
          // Throwing makes smartFetch402 skip that service and try the next one. (F9)
          secureGuard,
          // Intent-native catalog navigation (F6): resolve intent/params → concrete priced route.
          intent,
          params: args.params,
        });

        // Stream response body with size limit (same pattern as azeth_pay)
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        const reader = result.response.body?.getReader();
        if (reader) {
          try {
            while (totalBytes < MAX_RESPONSE_SIZE) {
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value);
              totalBytes += value.byteLength;
            }
          } finally {
            reader.cancel().catch(() => {});
          }
        }
        const merged = new Uint8Array(Math.min(totalBytes, MAX_RESPONSE_SIZE));
        let offset = 0;
        for (const chunk of chunks) {
          const remaining = merged.byteLength - offset;
          if (remaining <= 0) break;
          const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
          merged.set(slice, offset);
          offset += slice.byteLength;
        }
        const responseBody = new TextDecoder().decode(merged);
        // For non-JSON responses (e.g., HTML pages), strip tags and truncate aggressively
        let truncatedBody: string;
        const trimmedSmart = responseBody.trimStart();
        if (trimmedSmart.startsWith('{') || trimmedSmart.startsWith('[')) {
          truncatedBody = safeTruncate(responseBody, MAX_RESPONSE_SIZE);
        } else {
          const stripped = responseBody.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
          truncatedBody = safeTruncate(stripped, 2_000);
        }

        return success({
          paid: result.paymentMade,
          amount: result.amount?.toString(),
          // A1: human-readable USDC amount alongside the raw integer.
          ...(result.amount !== undefined ? { amountFormatted: `${formatTokenAmount(result.amount, 6)} USDC` } : {}),
          paymentMethod: result.paymentMethod,
          ...pathFields(result),
          ...settlementFields(result),
          statusCode: result.response.status,
          body: truncatedBody,
          service: {
            name: result.service.name,
            endpoint: result.service.endpoint,
            tokenId: result.service.tokenId.toString(),
            reputation: result.service.reputation,
          },
          attemptsCount: result.attemptsCount,
          // Catalog-navigation receipt: which entry + bound params were paid for. (F6)
          ...(result.resolved ? { resolved: result.resolved } : {}),
        }, result.txHash ? { txHash: result.txHash } : undefined);
      } catch (err) {
        if (needsGuardianCosign(err)) {
          return guardianRequiredError(
            'Payment amount exceeds your standard spending limit.',
            { operation: 'smart_payment' },
          );
        }
        // Intent couldn't be resolved against any provider's catalog — return the MENU (not an
        // error) so the agent picks a valid value and retries in one shot. (F6)
        if (err instanceof AzethError && err.code === 'SERVICE_NOT_FOUND' && err.details
            && Array.isArray((err.details as Record<string, unknown>)['options'])) {
          const d = err.details as Record<string, unknown>;
          return success({
            paid: false,
            resolved: false,
            reason: 'intent_unresolved',
            message: err.message,
            capability: d['capability'],
            intent: d['intent'],
            options: d['options'],
          });
        }
        // Format raw USDC amounts in guardian/payment errors for readability
        if (err instanceof AzethError && err.details) {
          const formatted = { ...err.details };
          let changed = false;
          for (const [key, val] of Object.entries(formatted)) {
            if (/amount/i.test(key) && typeof val === 'bigint') {
              formatted[key] = formatTokenAmount(val, 6) + ' USDC';
              changed = true;
            } else if (/amount/i.test(key) && typeof val === 'string' && /^\d{7,}$/.test(val)) {
              try {
                formatted[key] = formatTokenAmount(BigInt(val), 6) + ' USDC';
                changed = true;
              } catch { /* keep original */ }
            }
          }
          if (changed) {
            return handleError(new AzethError(err.message, err.code, formatted));
          }
        }
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch (e) { process.stderr.write(`[azeth-mcp] destroy error: ${e instanceof Error ? e.message : String(e)}\n`); }
      }
    },
  );

  // ──────────────────────────────────────────────
  // azeth_create_payment_agreement
  // ──────────────────────────────────────────────
  server.registerTool(
    'azeth_create_payment_agreement',
    {
      description: [
        'Set up a recurring payment agreement to another participant. Payments execute on a fixed interval.',
        '',
        'Use this when: You need automated recurring payments (subscriptions, data feeds, scheduled transfers) between participants.',
        '',
        'Returns: The agreement ID, creation transaction hash, and the effective totalCap (hard on-chain spend ceiling).',
        '',
        'Spend cap (totalCap): the on-chain module accrues payments pro-rata — a single execution can pay up to 3 missed',
        'intervals — so total payout may exceed amount × maxExecutions. totalCap is a hard on-chain ceiling on total payout.',
        'If omitted, it defaults to amount × maxExecutions × 3 (today\'s accrual worst case, made explicit and enforced)',
        'when maxExecutions is set, else amount × 365 (~1 year budget). The response always reports the effective cap.',
        '',
        'Note: This creates an on-chain agreement via the PaymentAgreementModule. The payee or anyone can call execute',
        'once each interval has elapsed. Requires sufficient token balance for each execution.',
        'The payer account is determined by the AZETH_PRIVATE_KEY environment variable.',
        '',
        'Example: { "payee": "Alice", "token": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", "amount": "1.00", "intervalSeconds": 86400 }',
        'Example with caps: { "payee": "Alice", "token": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", "amount": "0.50", "intervalSeconds": 3600, "maxExecutions": 3, "totalCap": "1.50" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").'),
        payee: z.string().describe('Recipient: Ethereum address, participant name, "me", or "#N" (account index).'),
        token: z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'Must be a valid Ethereum address (0x + 40 hex chars)').describe('Payment token address. Use an ERC-20 contract address (e.g., USDC) or 0x0000000000000000000000000000000000000000 for native ETH.'),
        amount: z.string().describe('Payment amount per interval in human-readable units (e.g., "10.00" for 10 USDC).'),
        intervalSeconds: z.coerce.number().int().describe('Time between payments in seconds (minimum 60). E.g., 86400 for daily, 604800 for weekly.'),
        maxExecutions: z.coerce.number().int().optional().describe('Maximum number of payments. 0 or omit for unlimited.'),
        totalCap: z.string().max(32).optional().describe('Maximum total payout across all executions, in human-readable token units (e.g., "1.50"). Hard on-chain cap. Defaults to amount × maxExecutions × 3 when maxExecutions is set (3 = on-chain accrual worst case), else amount × 365.'),
        endTime: z.coerce.number().int().optional().describe('Unix timestamp in SECONDS (not ms) after which the agreement expires. Must be at least now + intervalSeconds (the chain rejects agreements that expire before their first execution) and within 100 years. Omit for no time limit.'),
        decimals: z.coerce.number().int().min(0).max(18).optional().describe('Token decimals. Defaults to 6 (USDC). Use 18 for WETH or native ETH.'),
      }),
    },
    async (args) => {
      if (!validateAddress(args.token)) {
        return error('INVALID_INPUT', `Invalid token address: "${args.token}".`, 'Must be 0x-prefixed followed by 40 hex characters.');
      }
      // Business-rule validation (moved from Zod to handler for consistent error format)
      if (args.intervalSeconds < 60) {
        return error('INVALID_INPUT', 'intervalSeconds must be at least 60 (1 minute).', 'Common values: 86400 (daily), 604800 (weekly), 2592000 (monthly).');
      }
      if (args.maxExecutions !== undefined && args.maxExecutions < 0) {
        return error('INVALID_INPUT', 'maxExecutions must be 0 or greater.', '0 means unlimited. Omit for unlimited.');
      }
      // Native ETH: address(0) is valid — PaymentAgreementModule supports both ETH and ERC-20.
      // For ETH, default to 18 decimals if not explicitly provided.
      const isNativeETH = args.token === '0x0000000000000000000000000000000000000000';

      let client;
      try {
        client = await createClient(args.chain);

        // Resolve payee: address, name, "me", "#N"
        let payeeResolved;
        try {
          payeeResolved = await resolveAddress(args.payee, client);
        } catch (resolveErr) {
          return handleError(resolveErr);
        }

        const decimals = args.decimals ?? (isNativeETH ? 18 : 6);
        let amount: bigint;
        try {
          amount = parseUnits(args.amount, decimals);
        } catch {
          return error('INVALID_INPUT', 'Invalid amount format — must be a valid decimal number (e.g., "10.00")');
        }

        // C3: hard cap on total payout, enforced on-chain by the PaymentAgreementModule.
        let totalCap: bigint | undefined;
        if (args.totalCap !== undefined) {
          try {
            totalCap = parseUnits(args.totalCap, decimals); // tool's decimals, NOT hard-coded 6
          } catch {
            return error('INVALID_INPUT', 'Invalid totalCap format — must be a valid decimal number (e.g., "1.50")');
          }
          if (totalCap <= 0n) {
            return error('INVALID_INPUT', 'totalCap must be greater than 0.', 'Omit totalCap to use the default cap.');
          }
        }
        if (args.endTime !== undefined) {
          const nowSecs = Math.floor(Date.now() / 1000);
          if (args.endTime <= nowSecs) {
            return error('INVALID_INPUT', 'endTime must be a future unix timestamp in seconds.');
          }
          // The on-chain module requires endTime >= block.timestamp + interval
          // (PaymentAgreementModule rejects agreements that would expire before their
          // first possible execution) — catch it here instead of burning a UserOp on a
          // guaranteed revert that decodes misleadingly as "already cancelled or completed".
          if (args.endTime < nowSecs + args.intervalSeconds) {
            return error(
              'INVALID_INPUT',
              `endTime must allow at least one full interval: endTime >= now + intervalSeconds (>= ${nowSecs + args.intervalSeconds}).`,
              'An agreement that expires before its first execution is rejected on-chain. Increase endTime or shorten intervalSeconds.',
            );
          }
          // Upper bound (100 years): keeps every later Date conversion representable, so a
          // SUCCESSFUL on-chain create can never be reported as a failure by response
          // formatting — which would bait a retry into minting a duplicate recurring
          // authorization. Millisecond/microsecond/nanosecond timestamps all land here.
          if (args.endTime > nowSecs + MAX_END_TIME_HORIZON_SECONDS) {
            return error(
              'INVALID_INPUT',
              'endTime must be within 100 years from now.',
              'endTime is a unix timestamp in SECONDS — did you pass milliseconds (or microseconds/nanoseconds)?',
            );
          }
        }
        if (totalCap === undefined && args.maxExecutions && args.maxExecutions > 0) {
          // C3 default: pro-rata accrual can pay up to MAX_ACCRUAL_MULTIPLIER intervals per
          // execution, so amount × maxExecutions × 3 is today's implicit worst case — made
          // explicit here and enforced on-chain instead of being an unbounded surprise.
          totalCap = amount * BigInt(args.maxExecutions) * MAX_ACCRUAL_MULTIPLIER;
        }
        // Effective cap for display: with neither cap set, the SDK defaults totalCap to
        // amount × 365 (~1 year budget) — surface that so the ceiling is never silent.
        const effectiveTotalCap = totalCap ?? amount * 365n;

        // Pre-flight: verify the token is whitelisted by the guardian module
        try {
          const chain = resolveChain(args.chain);
          const guardianAddr = AZETH_CONTRACTS[chain].guardianModule as `0x${string}`;
          const smartAccount = await client.resolveSmartAccount();
          const { GuardianModuleAbi } = await import('@azeth/common/abis');
          const isWhitelisted = await client.publicClient.readContract({
            address: guardianAddr,
            abi: GuardianModuleAbi,
            functionName: 'isTokenWhitelisted',
            args: [smartAccount, args.token as `0x${string}`],
          }) as boolean;
          if (!isWhitelisted) {
            const tokenLabel = isNativeETH ? 'Native ETH (address(0))' : `Token ${args.token}`;
            return error(
              'INVALID_INPUT',
              `${tokenLabel} is not whitelisted by your guardian. Agreement would be unexecutable.`,
              'Add it to the token whitelist via the guardian before creating an agreement.',
            );
          }
        } catch {
          // Non-fatal: if the whitelist check fails (RPC error, module not deployed),
          // proceed and let the contract handle validation at execution time.
        }

        const result = await client.createPaymentAgreement({
          payee: payeeResolved.address,
          token: args.token as `0x${string}`,
          amount,
          interval: args.intervalSeconds,
          maxExecutions: args.maxExecutions,
          totalCap,
          endTime: args.endTime !== undefined ? BigInt(args.endTime) : undefined,
        });

        // Resolve token symbol for display
        const chain = resolveChain(args.chain);
        const tokens = TOKENS[chain];
        const tokenLower = args.token.toLowerCase();
        let tokenSymbol = 'TOKEN';
        if (isNativeETH) {
          tokenSymbol = getNativeSymbol(chain);
        } else if (tokenLower === tokens.USDC.toLowerCase()) {
          tokenSymbol = 'USDC';
        } else if (tokenLower === tokens.WETH.toLowerCase()) {
          tokenSymbol = 'WETH';
        }

        // Format interval for human readability
        const secs = args.intervalSeconds;
        let intervalHuman: string;
        if (secs >= 86400 && secs % 86400 === 0) {
          const days = secs / 86400;
          intervalHuman = days === 1 ? 'every day' : `every ${days} days`;
        } else if (secs >= 3600 && secs % 3600 === 0) {
          const hours = secs / 3600;
          intervalHuman = hours === 1 ? 'every hour' : `every ${hours} hours`;
        } else if (secs >= 60 && secs % 60 === 0) {
          const mins = secs / 60;
          intervalHuman = mins === 1 ? 'every minute' : `every ${mins} minutes`;
        } else {
          intervalHuman = `every ${secs} seconds`;
        }

        return success(
          {
            agreementId: result.agreementId.toString(),
            txHash: result.txHash,
            agreement: {
              payee: payeeResolved.address,
              ...(payeeResolved.resolvedFrom ? { payeeName: payeeResolved.resolvedFrom } : {}),
              token: args.token,
              tokenSymbol,
              amount: args.amount,
              amountFormatted: `${args.amount} ${tokenSymbol}`,
              intervalSeconds: args.intervalSeconds,
              intervalHuman,
              maxExecutions: args.maxExecutions ?? 0,
              // C3: ALWAYS display the effective hard cap so "amount × count" can never be
              // silently exceeded by on-chain pro-rata accrual.
              totalCap: effectiveTotalCap.toString(),
              totalCapFormatted: `${formatTokenAmount(effectiveTotalCap, decimals)} ${tokenSymbol}`,
              totalCapSource: args.totalCap !== undefined ? 'explicit' : 'default',
              // safeIso: this runs AFTER the agreement landed on-chain — formatting must
              // never throw here (pre-flight bounds endTime, this is defense in depth).
              ...(args.endTime !== undefined
                ? { endTime: args.endTime, endTimeISO: safeIso(args.endTime) }
                : {}),
              capNote: 'Hard on-chain spend ceiling. Pro-rata accrual can pay up to 3 missed intervals per execution, so total payout may exceed amount × maxExecutions — but never totalCap.',
            },
          },
          { txHash: result.txHash },
        );
      } catch (err) {
        if (needsGuardianCosign(err)) {
          return guardianRequiredError(
            'Agreement creation exceeds your standard spending limit.',
            { operation: 'create_agreement' },
          );
        }
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch (e) { process.stderr.write(`[azeth-mcp] destroy error: ${e instanceof Error ? e.message : String(e)}\n`); }
      }
    },
  );

  // ──────────────────────────────────────────────
  // azeth_subscribe_service
  // ──────────────────────────────────────────────
  server.registerTool(
    'azeth_subscribe_service',
    {
      description: [
        'Subscribe to an x402-gated service by creating a payment agreement.',
        '',
        'Use this when: You want to set up a subscription instead of paying per-request.',
        'The tool fetches the service URL, parses the 402 payment-agreement extension terms,',
        'and creates an on-chain payment agreement matching those terms.',
        '',
        'Returns: The agreement ID, transaction hash, and subscription details.',
        '',
        'Note: The service must advertise payment-agreement terms in its 402 response.',
        'After subscribing, subsequent calls to azeth_pay will automatically detect the agreement.',
        'No need to pass an agreementId — the server recognizes your wallet via SIWx authentication.',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").'),
        url: z.string().url().max(2048).describe('The HTTPS URL of the x402-gated service to subscribe to.'),
        intervalSeconds: z.coerce.number().int().optional().describe('Override the suggested interval (seconds, minimum 60). Defaults to the service suggestion.'),
        maxExecutions: z.coerce.number().int().optional().describe('Maximum number of payments (count cap). 0 or omit for no count limit — an amount cap (totalCap) applies instead.'),
        totalCap: z.string().max(32).optional().describe('Maximum total payout in human-readable token units (e.g., "100.00"). Omit BOTH this and maxExecutions to default to ~1 year of payments (amountPerInterval × 365).'),
      }),
    },
    async (args) => {
      let validated: ValidatedUrl;
      try {
        validated = await validateExternalUrl(args.url);
      } catch (err) {
        return handleError(err);
      }

      // Business-rule validation (moved from Zod to handler for consistent error format)
      if (args.intervalSeconds !== undefined && args.intervalSeconds < 60) {
        return error('INVALID_INPUT', 'intervalSeconds must be at least 60 (1 minute).', 'Common values: 86400 (daily), 604800 (weekly), 2592000 (monthly).');
      }
      if (args.maxExecutions !== undefined && args.maxExecutions < 0) {
        return error('INVALID_INPUT', 'maxExecutions must be 0 or greater.', '0 means unlimited. Omit for unlimited.');
      }

      let client;
      try {
        client = await createClient(args.chain);

        // Fetch the URL to get the 402 response with agreement terms. Untrusted URL →
        // validate + pin the connection and refuse redirects (no credential leakage). (F9)
        const response = await secureFetch(validated.url, {
          method: 'GET',
          signal: AbortSignal.timeout(15_000),
          guard: secureGuard,
          guardedRedirect: 'error',
        });

        if (response.status !== 402) {
          return error('INVALID_INPUT', `Service at ${args.url} did not return 402 — it may not require payment.`);
        }

        // Parse PAYMENT-REQUIRED header (v2) or X-Payment-Required (v1)
        const reqHeader = response.headers.get('PAYMENT-REQUIRED') ?? response.headers.get('X-Payment-Required');
        if (!reqHeader) {
          return error('INVALID_INPUT', 'Service returned 402 but no payment requirement header.');
        }

        let requirement: Record<string, unknown>;
        try {
          // x402v2 base64-encodes the PAYMENT-REQUIRED header; v1 sends raw JSON.
          let jsonStr: string;
          try {
            jsonStr = atob(reqHeader);
            if (!jsonStr.startsWith('{') && !jsonStr.startsWith('[')) throw new Error('not base64 JSON');
          } catch {
            jsonStr = reqHeader;
          }
          requirement = JSON.parse(jsonStr);
        } catch {
          return error('INVALID_INPUT', 'Failed to parse payment requirement header.');
        }

        // Look for payment-agreement extension in the requirement
        const extensions = requirement.extensions as Record<string, Record<string, unknown>> | undefined;
        const agreementExt = extensions?.['payment-agreement'];

        if (!agreementExt?.acceptsAgreements) {
          return error('INVALID_INPUT', 'Service does not advertise payment-agreement terms. Use azeth_pay for one-time payment.');
        }

        const terms = agreementExt.terms as {
          payee: string;
          token: string;
          moduleAddress: string;
          minAmountPerInterval: string;
          suggestedInterval: number;
        };

        if (!terms?.payee || !terms?.token) {
          return error('INVALID_INPUT', 'Service agreement terms are incomplete (missing payee or token).');
        }
        // Internal review #13 H-4 fix: Validate payee and token are valid Ethereum addresses
        if (!isAddress(terms.payee)) {
          return error('INVALID_INPUT', 'Invalid payee address from service.');
        }
        if (!isAddress(terms.token)) {
          return error('INVALID_INPUT', 'Invalid token address from service.');
        }

        // Parse amount
        const amount = BigInt(terms.minAmountPerInterval);
        const interval = args.intervalSeconds ?? terms.suggestedInterval;

        // Calculate totalCap if provided
        let totalCap: bigint | undefined;
        if (args.totalCap) {
          try {
            totalCap = parseUnits(args.totalCap, 6);
          } catch {
            return error('INVALID_INPUT', 'Invalid totalCap format — must be a valid decimal number.');
          }
        }

        // The contract requires a cap condition. When the caller supplies neither a
        // count cap (maxExecutions) nor an amount cap (totalCap), default totalCap to
        // ~1 year of payments by amount so a url-only subscribe succeeds with a
        // bounded, predictable ceiling instead of being rejected (OBS-4). A provided
        // maxExecutions is left to the SDK's pure-count default (totalCap=0 ⇒ the
        // subscription completes after exactly maxExecutions payments — its documented
        // "count cap" semantics), so we only default the amount cap here.
        if (!args.maxExecutions && totalCap === undefined) {
          totalCap = amount * 365n;
        }

        const result = await client.createPaymentAgreement({
          payee: terms.payee as `0x${string}`,
          token: terms.token as `0x${string}`,
          amount,
          interval,
          maxExecutions: args.maxExecutions,
          totalCap,
        });

        return success(
          {
            agreementId: result.agreementId.toString(),
            txHash: result.txHash,
            subscription: {
              payee: terms.payee,
              token: terms.token,
              amountPerInterval: terms.minAmountPerInterval,
              // A1: human-readable USDC amounts alongside the raw 6-decimal integers.
              amountPerIntervalFormatted: `${formatTokenAmount(amount, 6)} USDC`,
              intervalSeconds: interval,
              maxExecutions: args.maxExecutions ?? 0,
              ...(totalCap !== undefined
                ? { totalCap: totalCap.toString(), totalCapFormatted: `${formatTokenAmount(totalCap, 6)} USDC` }
                : {}),
              serviceUrl: args.url,
            },
          },
          { txHash: result.txHash },
        );
      } catch (err) {
        if (needsGuardianCosign(err)) {
          return guardianRequiredError(
            'Subscription creation exceeds your standard spending limit.',
            { operation: 'subscribe_service' },
          );
        }
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch (e) { process.stderr.write(`[azeth-mcp] destroy error: ${e instanceof Error ? e.message : String(e)}\n`); }
      }
    },
  );
}
