import { AzethError, formatTokenAmount, getNativeSymbol, type SupportedChainName } from '@azeth/common';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { decodeErrorSelector } from './error-selectors.js';

/** Structured success response returned by all MCP tools */
export interface ToolSuccess<T> {
  success: true;
  data: T;
  meta: {
    txHash?: string;
    blockNumber?: number;
    timestamp: string;
  };
}

/** Structured error response returned by all MCP tools */
export interface ToolError {
  success: false;
  error: {
    code: string;
    message: string;
    suggestion?: string;
  };
}

/** Format a successful tool result for MCP */
export function success<T>(data: T, meta?: { txHash?: string; blockNumber?: number }): CallToolResult {
  const result: ToolSuccess<T> = {
    success: true,
    data,
    meta: {
      ...meta,
      timestamp: new Date().toISOString(),
    },
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(result, bigintReplacer, 2) }],
  };
}

/** Format an error tool result for MCP */
export function error(code: string, message: string, suggestion?: string): CallToolResult {
  const result: ToolError = {
    success: false,
    error: { code, message, suggestion },
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    isError: true,
  };
}

/** Strip URLs, hex data, IP addresses, credentials, file paths, bearer tokens, and internal IDs from error messages */
function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/https?:\/\/[^\s)]+/g, '[redacted-url]')
    .replace(/0x[0-9a-fA-F]{64,}/g, '[redacted-hex]')
    // Standalone hex strings 32+ chars (e.g., XMTP InboxIDs without 0x prefix)
    .replace(/\b[0-9a-fA-F]{32,}\b/g, '[redacted-id]')
    .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?\b/g, '[redacted-ip]')
    // Catch bare hostnames from DNS errors (e.g., "ENOTFOUND api.example.invalid")
    .replace(/\b(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH)\s+\S+/g, '[network-error]')
    .replace(/(?:api[_-]?key|token|secret|password|auth)\s*[:=]\s*\S+/gi, '[redacted-credential]')
    // M-8: Additional sanitization patterns
    .replace(/\/(?:Users|home|root|var|tmp|etc)\/[^\s"')]+/g, '[redacted-path]')
    .replace(/[Bb]earer\s+[A-Za-z0-9\-._~+/]+=*/g, '[redacted-bearer]')
    .replace(/-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g, '[redacted-private-key]');
}

/** Convert an unknown error into a structured MCP error response */
export function handleError(err: unknown): CallToolResult {
  if (err instanceof AzethError) {
    // Defensive: if the AzethError message contains a known contract error selector
    // (e.g., from a bundler wrapping the revert data as text), upgrade the response
    // with the decoded human-readable message.
    const decoded = decodeErrorSelector(err.message);
    if (decoded) {
      return error(
        err.code,
        decoded.message,
        decoded.suggestion ?? getSuggestion(err.code, err.details),
      );
    }
    return error(
      err.code,
      sanitizeErrorMessage(err.message),
      getSuggestion(err.code, err.details),
    );
  }

  if (err instanceof Error) {
    // Attempt to decode contract revert selectors from the error message
    const decoded = decodeErrorSelector(err.message);
    if (decoded) {
      return error('CONTRACT_ERROR', decoded.message, decoded.suggestion ?? getSuggestion('CONTRACT_ERROR'));
    }
    return error('UNKNOWN_ERROR', sanitizeErrorMessage(err.message));
  }

  // M-8: Sanitize the String(err) fallback to prevent leaking sensitive data from non-Error objects
  const stringified = String(err);
  const decoded = decodeErrorSelector(stringified);
  if (decoded) {
    return error('CONTRACT_ERROR', decoded.message, decoded.suggestion ?? getSuggestion('CONTRACT_ERROR'));
  }
  return error('UNKNOWN_ERROR', sanitizeErrorMessage(stringified));
}

/** Provide helpful suggestions for known error codes */
function getSuggestion(code: string, details?: Record<string, unknown>): string | undefined {
  switch (code) {
    case 'BUDGET_EXCEEDED':
      if (details?.reason === 'FEE_BUDGET_EXCEEDED') {
        return 'The account\'s gas-fee budget is used up. Gas fees have their own budget: a budget per 24 hours, set at one tenth of the daily limit when the limits are set (in the native currency). Nothing was sent and no fee was paid. Retry later or use a paymaster.';
      }
      return 'Reduce the amount, wait for older spending to leave the rolling 24-hour window, or raise the spending limit via the guardian. Nothing was sent and no fee was paid.';
    case 'GUARDIAN_REJECTED': {
      const reason = details?.reason as string | undefined;
      switch (reason) {
        case 'EXCEEDS_TX_LIMIT':
          return `Single transaction exceeds per-tx USD limit${details?.maxTxAmountUSD ? ` (${String(details.maxTxAmountUSD)})` : ''}.${guardianTierHint(details)} Otherwise split into smaller amounts.`;
        case 'EXCEEDS_DAILY_LIMIT':
          return `Would push spending in the rolling 24-hour window past the daily spend limit${details?.dailySpendLimitUSD ? ` (${String(details.dailySpendLimitUSD)})` : ''}${details?.dailySpentUSD ? `. Spent in the last 24 hours: ${String(details.dailySpentUSD)}` : ''}.${guardianTierHint(details)} The window is rolling: wait for older spending to leave it, or raise the limit with azeth_propose_limits (takes effect after 24 hours; the guardian can veto it).`;
        case 'TARGET_NOT_WHITELISTED':
          return 'Target is not in the whitelist. Add via setTokenWhitelist or setProtocolWhitelist.';
        case 'TimelockNotExpired':
          return 'Not due yet: retry at the time given in the message. Nothing was sent and no fee was paid.';
        case 'ChangeAlreadyPending':
          return 'Another change is pending. Cancel it first (azeth_cancel_limits_change / azeth_cancel_emergency_withdrawal), or let the guardian veto it. Nothing was sent.';
        case 'NoPendingChange':
        case 'NoPendingEmergency':
          return 'Nothing is pending: check with azeth_get_guardrails. Nothing was sent.';
        case 'GuardrailChangeExpired':
        case 'EmergencyExpired':
          return 'It expired without being executed: start it again. Nothing was sent.';
        case 'EXCEEDS_GUARDIAN_TIER':
          return 'Not even the guardian\'s co-signature allows this amount. Send less, wait for older spending to leave the 24-hour window, or raise the guardian tier with azeth_propose_limits (24 hours; the guardian can veto it).';
        case 'ORACLE_STALE':
          return 'Chainlink price oracle is stale — this is common on testnet (Base Sepolia). Options: (1) use ETH transfers instead of USDC, (2) add a guardian co-signature, or (3) switch to Base mainnet where oracles update regularly.';
        default:
          return 'Blocked by guardian guardrails before sending (no fee paid). Check error details for the specific reason.';
      }
    }
    case 'INSUFFICIENT_BALANCE':
      return details?.balance !== undefined
        ? `Current balance: ${String(details.balance)}. Fund your account before retrying.`
        : 'Fund your account before retrying.';
    case 'SESSION_EXPIRED':
      return 'Create a new session key or re-authenticate.';
    case 'PAYMENT_FAILED': {
      const operation = details?.operation as string | undefined;
      switch (operation) {
        case 'agreement_execution':
          return 'Agreement execution failed. Check payer balance and agreement status with azeth_get_agreement.';
        case 'agreement_creation':
          return 'Failed to create agreement. Verify payee address and ensure the PaymentAgreementModule is installed.';
        case 'agreement_cancel':
          return 'Only the payer (creator) can cancel an agreement.';
        case 'smart_account_x402':
          return 'Smart account x402 payment failed. Common causes: (1) price feed stale on testnet — payments fail until it updates, (2) USDC not allowed for the account — use azeth_whitelist_token, (3) insufficient smart account USDC — use azeth_deposit, (4) spending limit for the last 24 hours reached — check with azeth_get_guardrails.';
        default:
          return 'Ensure you have sufficient USDC balance for x402 payments.';
      }
    }
    case 'AGREEMENT_NOT_FOUND':
      return 'Check the agreement ID with azeth_list_agreements. The agreement may have been created under a different account.';
    case 'SERVICE_NOT_FOUND':
      return 'Check the service name or try broader discovery parameters.';
    case 'REGISTRY_ERROR':
      return 'The trust registry may be temporarily unavailable. Retry shortly.';
    case 'CONTRACT_ERROR': {
      const aaCode = details?.aaErrorCode as string | undefined;
      if (aaCode) {
        const aaHints: Record<string, string> = {
          AA21: 'AA21 — account does not exist or is not deployed. Use azeth_create_account first.',
          AA23: 'AA23 — gas estimation failed (possible overflow or contract revert). Check transaction parameters.',
          AA24: 'AA24 — refused in validation (no fee paid): either the signer is not the account owner, or the gas-fee budget for the last 24 hours is used up (check feeBudget with azeth_get_guardrails), or the operation window was malformed.',
          AA22: 'AA22 — the operation\'s signed time window has passed or not started. Retry; the SDK signs a fresh 10-minute window.',
          AA25: 'AA25 — invalid nonce. The account nonce may be out of sync — retry the operation.',
          AA26: 'AA26 — verificationGasLimit too low. The operation requires more gas than estimated. Retry the operation.',
        };
        return aaHints[aaCode] ?? `ERC-4337 error ${aaCode}. Check bundler logs for details.`;
      }
      return 'On-chain contract execution failed. Check the error details for the specific revert reason.';
    }
    case 'ACCOUNT_NOT_FOUND':
      return 'No account with that name or address was found. Use azeth_accounts to list your accounts, or azeth_discover_services to find registered participants.';
    case 'NETWORK_ERROR': {
      const cause = details?.cause as string | undefined;
      if (cause === 'xmtp') {
        const origErr = details?.originalError as string | undefined;
        if (origErr && /installat/i.test(origErr)) {
          return 'XMTP installation limit reached. Revoke old installations or use a different identity.';
        }
        return 'XMTP messaging is unavailable. Verify XMTP_ENV and XMTP_ENCRYPTION_KEY are set correctly.';
      }
      if (cause === 'dns') return 'DNS resolution failed. Check your network connection and verify the hostname is correct.';
      if (cause === 'server') return 'Azeth server is unreachable. Check AZETH_SERVER_URL or retry later.';
      if (cause === 'bundler') return 'ERC-4337 bundler is unreachable. Check PIMLICO_API_KEY or AZETH_BUNDLER_URL settings.';
      return 'A network request failed. Check your connection and retry.';
    }
    case 'INVALID_INPUT': {
      if (details?.reason === 'PaymentSlotsNotExpired') {
        return 'Retry after the expiry given in the message; azeth_get_guardrails lists the batches with their status. Nothing was sent.';
      }
      if (details?.reason === 'PaymentSlotsAlreadyReleased') return 'Nothing left to release in this batch.';
      const matches = details?.matches as Array<{ tokenId: string; owner: string; name: string }> | undefined;
      if (matches && matches.length > 1) {
        const examples = matches.slice(0, 3).map(m => `#token:${m.tokenId}`).join(', ');
        return `Multiple matches found. Use a unique identifier: ${examples}, or provide the full address.`;
      }
      return 'Verify all input parameters match the expected format.';
    }
    case 'UNAUTHORIZED':
      return 'Ensure your private key is correct and you have the required permissions.';
    case 'ACCOUNT_EXISTS':
      return 'An account already exists. Use azeth_accounts to list existing accounts.';
    case 'INSUFFICIENT_PAYMENT':
      return 'Pay the service first: a rating weighs what your account paid that seller in the 90 days before rating (minus refunds).';
    case 'RECIPIENT_UNREACHABLE':
      return 'The recipient is not reachable on the XMTP network. Use azeth_check_reachability to verify before sending.';
    case 'SERVER_UNAVAILABLE':
      return 'The Azeth server is unreachable. On-chain operations still work. Check AZETH_SERVER_URL or retry later.';
    case 'OPERATION_REVERTED': {
      const fee = details?.feePaidWei !== undefined ? ` Fee paid: ${String(details.feePaidWei)} wei (native).` : '';
      const tx = typeof details?.txHash === 'string' ? ` Transaction: ${details.txHash}.` : '';
      return `The operation was included on-chain and reverted: its gas fee was paid, nothing else happened.${fee}${tx} Do not retry unchanged — check limits with azeth_get_guardrails and balances with azeth_balance first.`;
    }
    default:
      return undefined;
  }
}

/** One sentence on the guardian tier for a refusal above the standard limits (from the SDK's refusal details). */
function guardianTierHint(details?: Record<string, unknown>): string {
  if (!details || details['fitsGuardianTier'] === undefined) return '';
  const cap = details['guardianMaxTxAmountUSD'] !== undefined ? String(details['guardianMaxTxAmountUSD']) : 'the guardian-tier cap';
  const daily = details['guardianDailySpendLimitUSD'] !== undefined ? String(details['guardianDailySpendLimitUSD']) : 'the guardian-tier daily limit';
  return details['fitsGuardianTier'] === true
    ? ` It fits the guardian tier (up to ${cap} per payment, ${daily} in any 24 hours): with the guardian's co-signature it can be sent. Ask the guardian to approve it (azeth_transfer sends the request automatically when no guardian key is configured; the guardian approves with azeth_guardian_approve; you complete with azeth_guardian_status).`
    : ` It is also above the guardian tier (up to ${cap} per payment, ${daily} in any 24 hours): not even the guardian's co-signature allows it.`;
}

/** Maximum unix-seconds timestamp representable by a JS Date (8.64e15 ms / 1000). */
const MAX_DATE_EPOCH_SECONDS = 8_640_000_000_000;

/** Format a unix-seconds timestamp as an ISO-8601 string WITHOUT ever throwing.
 *
 *  `new Date(secs * 1000).toISOString()` throws RangeError beyond ±8.64e12 seconds,
 *  and on-chain uint256 timestamps (e.g. a PaymentAgreement endTime created by a
 *  non-MCP client) can exceed that. A tool that has already landed a transaction —
 *  or is merely READING chain state — must never report failure because a stored
 *  timestamp is absurd; fall back to the raw seconds value instead. */
export function safeIso(epochSeconds: number | bigint): string {
  const secs = typeof epochSeconds === 'bigint' ? Number(epochSeconds) : epochSeconds;
  if (!Number.isFinite(secs) || Math.abs(secs) > MAX_DATE_EPOCH_SECONDS) {
    return `unrepresentable (${epochSeconds.toString()} seconds since epoch)`;
  }
  return new Date(secs * 1000).toISOString();
}

/** Format a bigint 18-decimal USD amount with adaptive precision.
 *  Shows 2 decimals for normal amounts; falls back to 6 decimals for micro-amounts
 *  that would otherwise round to "$0". */
export function formatUSD(amount: bigint): string {
  if (amount === 0n) return '$0';
  const coarse = formatTokenAmount(amount, 18, 2);
  if (coarse !== '0') return '$' + coarse;
  // Micro-amount: show 6 decimals for transparency
  const fine = formatTokenAmount(amount, 18, 6);
  return fine === '0' ? '<$0.000001' : '$' + fine;
}

/** Re-exported from `@azeth/common` (the single shared USD-to-wad conversion) for existing importers. */
export { usdToWad } from '@azeth/common';

/** True when an operation was refused because it needs the guardian's co-signature: the SDK pre-flight (or the
 *  chain, for an included op) reported `UserOpNeedsGuardian` (stale price, whitelist addition) or
 *  `UserOpExceedsLimits` (above the standard tier; the guardian tier may allow it). An `AA24` from the bundler is
 *  NOT such a case any more: since the validation/execution split it means a bad owner signature or an exhausted
 *  gas-fee budget. */
export function needsGuardianCosign(err: unknown): boolean {
  if (!(err instanceof AzethError)) return false;
  const reason = err.details?.['reason'];
  return reason === 'UserOpNeedsGuardian' || reason === 'UserOpExceedsLimits';
}

/** Generate a guardian-related error response with actionable remediation guidance.
 *  Used when the pre-flight (or an included op) reports that the guardian co-signature is required. */
export function guardianRequiredError(
  reason: string,
  details: {
    operation?: string;
    amount?: string;
    limit?: string;
    guardianAddress?: string;
  },
): CallToolResult {
  const hasGuardianKey = !!process.env['AZETH_GUARDIAN_KEY'];
  const hasAutoSign = process.env['AZETH_GUARDIAN_AUTO_SIGN']?.toLowerCase() === 'true';

  const lines: string[] = [
    `Guardian co-signature required: ${reason}`,
    '',
  ];

  if (details.amount && details.limit) {
    lines.push(`Attempted: ${details.amount}`);
    lines.push(`Standard limit: ${details.limit}`);
    lines.push('');
  }

  if (hasGuardianKey && hasAutoSign) {
    // Auto-sign is ON but operation still failed — indicates key mismatch
    lines.push('AZETH_GUARDIAN_KEY is set with AZETH_GUARDIAN_AUTO_SIGN=true, but the operation still failed.');
    lines.push('The guardian address derived from AZETH_GUARDIAN_KEY may not match the guardian in your account guardrails.');
    lines.push('');
    lines.push('To fix:');
    lines.push('1. Run azeth_get_guardrails to see the guardian address for your account');
    lines.push('2. Verify AZETH_GUARDIAN_KEY derives to that same address');
    lines.push('3. If mismatched, update AZETH_GUARDIAN_KEY, or change the guardian with azeth_propose_limits (24-hour delay; the current guardian can veto it)');
  } else {
    lines.push('How to resolve:');
    lines.push('');
    lines.push('Option 1 (recommended): ask the guardian to approve this one operation. Nothing is shared: the guardian signs');
    lines.push('  with its own key, in its own process.');
    lines.push('  - azeth_transfer and the whitelist tools send the request over XMTP automatically when this process has no');
    lines.push('    guardian key with auto-sign; the result is "waiting_for_guardian" with a request_id.');
    lines.push('  - The guardian reviews what it signs (recipient, amount in dollars, account) and approves with azeth_guardian_approve.');
    lines.push('  - You complete with azeth_guardian_status { "request_id": "..." }: the co-signed operation is checked and sent.');
    lines.push('  - Needs XMTP on both sides (XMTP_ENCRYPTION_KEY, same XMTP_ENV); the guardian must have used XMTP once with its key.');
    lines.push('');
    lines.push('Option 2: stay within the standard limits (split into smaller amounts, or wait for older spending to leave the');
    lines.push('  24-hour window), or raise the limits with azeth_propose_limits (takes effect after 24 hours; the guardian can veto it).');
    lines.push('');
    lines.push('Option 3 (tests only, or a guardian service you run separately): AZETH_GUARDIAN_KEY + AZETH_GUARDIAN_AUTO_SIGN=true');
    lines.push('  makes this process co-sign every operation itself. WARNING: an account whose guardian key sits beside its owner');
    lines.push('  key is unprotected — whoever obtains this process\'s keys can spend up to the guardian-tier limits.');
    if (hasGuardianKey) {
      lines.push('');
      lines.push('Note: AZETH_GUARDIAN_KEY is set here without AZETH_GUARDIAN_AUTO_SIGN=true, so this process does not co-sign.');
    }
    if (details.guardianAddress) {
      lines.push('');
      lines.push(`Guardian address: ${details.guardianAddress}`);
    }
  }

  // Return through the structured error envelope (matching every other tool error)
  // so agents can branch on error.code. The multi-line remediation guidance is
  // preserved verbatim in error.suggestion. (F7: previously returned as plain text.)
  const [headline, ...rest] = lines;
  const guidance = rest.join('\n').trim();
  return error(
    'GUARDIAN_COSIGN_REQUIRED',
    headline ?? `Guardian co-signature required: ${reason}`,
    guidance.length > 0 ? guidance : undefined,
  );
}

/** JSON replacer that converts bigint values to strings */
function bigintReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return value;
}

/** Label for the `token` field of a transfer or deposit result.
 *
 *  The SDK returns the sentinel `'ETH'` for a transfer of the chain's native currency on every chain. The
 *  native currency is not ETH everywhere (Arc testnet: USDC, 18 decimals), so tool output shows the chain's
 *  native symbol. An ERC-20 token address is returned unchanged.
 *
 *  @param token - `result.token` of `AzethKit.transfer()` / `AzethKit.deposit()`
 *  @param chain - Chain the tool call ran on
 */
export function nativeTokenLabel(token: string, chain: SupportedChainName): string {
  return token === 'ETH' ? getNativeSymbol(chain) : token;
}
