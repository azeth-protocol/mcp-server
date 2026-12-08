import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { TOKENS, type Guardrails } from '@azeth/common';
import { GuardianModuleAbi } from '@azeth/common/abis';
import { formatUnits, parseUnits } from 'viem';
import { createClient, resolveChain, validateAddress } from '../utils/client.js';
import { resolveSmartAccount } from '../utils/resolve.js';
import { success, error, handleError, formatUSD, safeIso } from '../utils/response.js';
import { resolveEvacuationToken } from './guardian-actions.js';

const CHAIN_DESCRIPTION = 'Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").';
const ACCOUNT_DESCRIPTION = 'Smart account: address, name, "me" or "#N". Defaults to your first smart account.';
const NATIVE = '0x0000000000000000000000000000000000000000';
/** GuardianModule.GUARDRAIL_CHANGE_EXPIRY (72 hours after a change becomes due). */
const CHANGE_EXPIRY_SECONDS = 72n * 3600n;

const usdAmount = (label: string) => z.coerce.number().positive().max(1e12).optional().describe(`${label} in USD (e.g. 0.5). Omit to keep the current value.`);

/** Guardrails in plain dollars. */
export function formatRails(g: Guardrails): Record<string, string> {
  return {
    maxTxAmountUSD: formatUSD(g.maxTxAmountUSD),
    dailySpendLimitUSD: formatUSD(g.dailySpendLimitUSD),
    guardianMaxTxAmountUSD: formatUSD(g.guardianMaxTxAmountUSD),
    guardianDailySpendLimitUSD: formatUSD(g.guardianDailySpendLimitUSD),
    guardian: g.guardian,
    emergencyWithdrawTo: g.emergencyWithdrawTo,
  };
}

/** Register the owner's limit, emergency-withdrawal and payment-slot tools. */
export function registerLimitTools(server: McpServer): void {
  // ── azeth_propose_limits ──
  server.registerTool(
    'azeth_propose_limits',
    {
      description: [
        'OWNER tool: change the account\'s limits, guardian or emergency address (GuardianModule.proposeGuardrailChange).',
        '',
        'Unspecified fields keep their current value. What happens depends on the change:',
        '  - Only lower (or equal) limits, same guardian, same emergency address: applies AT ONCE ("outcome": "applied").',
        '    Outstanding payment-slot batches are voided.',
        '  - Anything else (a higher limit, a new guardian, a new emergency address): PENDING for 24 hours. The guardian',
        '    can veto it until it is applied; apply it with azeth_apply_limits after the 24 hours (within 72 hours after',
        '    that), or cancel it with azeth_cancel_limits_change.',
        '  - While a change is pending no new proposal is accepted, not even a tightening: cancel the pending one first.',
        'The guardian tier must stay at or above the standard tier. One UserOperation, simulated first.',
        '',
        'Example (tighten): { "maxTxAmountUSD": 0.5 }   Example (loosen): { "dailySpendLimitUSD": 10 }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        smartAccount: z.string().optional().describe(ACCOUNT_DESCRIPTION),
        maxTxAmountUSD: usdAmount('Per-payment cap'),
        dailySpendLimitUSD: usdAmount('Limit for any 24 hours'),
        guardianMaxTxAmountUSD: usdAmount('Per-payment cap with the guardian\'s co-signature'),
        guardianDailySpendLimitUSD: usdAmount('Limit for any 24 hours with the guardian\'s co-signature'),
        guardian: z.string().optional().describe('New guardian address (always a 24-hour, vetoable change).'),
        emergencyWithdrawTo: z.string().optional().describe('New emergency address (always a 24-hour, vetoable change).'),
      }),
    },
    async (args) => {
      for (const [field, v] of [['guardian', args.guardian], ['emergencyWithdrawTo', args.emergencyWithdrawTo]] as const) {
        if (v !== undefined && !validateAddress(v)) return error('INVALID_INPUT', `Invalid ${field} address: "${v}".`);
      }
      const changes = {
        ...(args.maxTxAmountUSD !== undefined ? { maxTxAmountUSD: args.maxTxAmountUSD } : {}),
        ...(args.dailySpendLimitUSD !== undefined ? { dailySpendLimitUSD: args.dailySpendLimitUSD } : {}),
        ...(args.guardianMaxTxAmountUSD !== undefined ? { guardianMaxTxAmountUSD: args.guardianMaxTxAmountUSD } : {}),
        ...(args.guardianDailySpendLimitUSD !== undefined ? { guardianDailySpendLimitUSD: args.guardianDailySpendLimitUSD } : {}),
        ...(args.guardian !== undefined ? { guardian: args.guardian as `0x${string}` } : {}),
        ...(args.emergencyWithdrawTo !== undefined ? { emergencyWithdrawTo: args.emergencyWithdrawTo as `0x${string}` } : {}),
      };
      if (Object.keys(changes).length === 0) return error('INVALID_INPUT', 'Nothing to change: give at least one limit or address.');
      let client;
      try {
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        const r = await client.proposeLimits(changes, account);
        return success({
          account: r.account,
          outcome: r.outcome,
          takesEffect: r.outcome === 'applied' ? 'now' : safeIso(r.executeAfter ?? 0n),
          ...(r.outcome === 'pending' ? {
            applyFrom: safeIso(r.executeAfter ?? 0n),
            applyUntil: safeIso((r.executeAfter ?? 0n) + CHANGE_EXPIRY_SECONDS),
            guardianCanVeto: true,
            changeHash: r.changeHash,
            loosens: r.loosens,
          } : {}),
          previous: formatRails(r.previous),
          proposed: formatRails(r.proposed),
          message: r.message,
        }, { txHash: r.txHash });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* keep the original result */ }
      }
    },
  );

  // ── azeth_apply_limits ──
  server.registerTool(
    'azeth_apply_limits',
    {
      description: [
        'OWNER tool: apply the pending limit change once its 24-hour delay has passed (GuardianModule.executeGuardrailChange).',
        'Refused before the delay (the answer says from when), after it expired (72 hours after it became due) or when',
        'nothing is pending. Applying also voids outstanding payment-slot batches and sets the gas-fee budget to one tenth',
        'of the new daily limit. See azeth_get_guardrails for the pending change.',
        '',
        'Example: { }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        smartAccount: z.string().optional().describe(ACCOUNT_DESCRIPTION),
      }),
    },
    async (args) => {
      let client;
      try {
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        const r = await client.applyLimitsChange(account);
        return success({ account: r.account, applied: formatRails(r.applied), message: 'The pending change is now in force.' }, { txHash: r.txHash });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* keep the original result */ }
      }
    },
  );

  // ── azeth_cancel_limits_change ──
  server.registerTool(
    'azeth_cancel_limits_change',
    {
      description: [
        'OWNER tool: cancel the account\'s pending limit change (GuardianModule.cancelGuardrailChange). The current limits',
        'stay in force. (The guardian cancels with azeth_guardian_veto instead.)',
        '',
        'Example: { }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        smartAccount: z.string().optional().describe(ACCOUNT_DESCRIPTION),
      }),
    },
    async (args) => {
      let client;
      try {
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        const r = await client.cancelLimitsChange(account);
        return success({ account: r.account, cancelledChangeHash: r.cancelledChangeHash, message: 'Pending limit change cancelled; the current limits stay in force.' }, { txHash: r.txHash });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* keep the original result */ }
      }
    },
  );

  // ── azeth_start_emergency_withdrawal ──
  server.registerTool(
    'azeth_start_emergency_withdrawal',
    {
      description: [
        'OWNER tool: start an emergency withdrawal of one token (GuardianModule.initiateEmergencyWithdraw).',
        'It can be executed after ONE HOUR (within the following 24 hours) with azeth_execute_emergency_withdrawal, and',
        'only to the emergency address registered on-chain. Starting it voids outstanding payment-slot batches. You or',
        'the guardian can cancel it (azeth_cancel_emergency_withdrawal). Nothing moves when it is started.',
        '',
        'Example: { "token": "USDC" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        smartAccount: z.string().optional().describe(ACCOUNT_DESCRIPTION),
        token: z.string().optional().describe('"USDC" (default), "ETH"/"native", or a token contract address.'),
      }),
    },
    async (args) => {
      let client;
      try {
        const chain = resolveChain(args.chain);
        const token = resolveEvacuationToken(args.token ?? 'USDC', chain);
        if (!token) return error('INVALID_INPUT', `Unknown token "${args.token}".`, 'Use "USDC", "ETH", or a token contract address.');
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        const r = await client.startEmergencyWithdrawal(token, account);
        return success({
          account: r.account, token: r.token, destination: r.destination,
          executableFrom: safeIso(r.executeAfter), executableUntil: safeIso(r.executableUntil), message: r.message,
        }, { txHash: r.txHash });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* keep the original result */ }
      }
    },
  );

  // ── azeth_execute_emergency_withdrawal ──
  server.registerTool(
    'azeth_execute_emergency_withdrawal',
    {
      description: [
        'OWNER tool: execute a started emergency withdrawal once its one-hour delay has passed: one transfer of the token',
        'to the registered emergency address, outside the spending limits. Default amount: the whole balance. Refused',
        'before it is due, after it expired (24 hours after it became due) or when none was started. The gas fee still',
        'needs the fee budget or a paymaster.',
        '',
        'Example: { }   Example (part, native): { "amount": "0.01" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        smartAccount: z.string().optional().describe(ACCOUNT_DESCRIPTION),
        amount: z.string().optional().describe('Amount in token units (e.g. "0.5"). Omit to withdraw the whole balance.'),
        decimals: z.coerce.number().int().min(0).max(36).optional().describe('Token decimals; needed with "amount" for a token other than USDC or the native currency.'),
      }),
    },
    async (args) => {
      let client;
      try {
        const chain = resolveChain(args.chain);
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        let amount: bigint | undefined;
        let decimals: number | undefined;
        if (args.amount !== undefined) {
          const pending = await client.publicClient.readContract({
            address: client.addresses.guardianModule,
            abi: GuardianModuleAbi,
            functionName: 'getPendingEmergency',
            args: [account],
          }) as { token: `0x${string}` };
          decimals = pending.token === NATIVE ? 18 : pending.token.toLowerCase() === TOKENS[chain].USDC.toLowerCase() ? 6 : args.decimals;
          if (decimals === undefined) return error('INVALID_INPUT', 'decimals is required with "amount" for this token.');
          try { amount = parseUnits(args.amount, decimals); } catch { return error('INVALID_INPUT', 'Invalid amount format — must be a decimal number.'); }
        }
        const r = await client.executeEmergencyWithdrawal({ account, ...(amount !== undefined ? { amount } : {}) });
        const shownDecimals = r.token === NATIVE ? 18 : r.token.toLowerCase() === TOKENS[chain].USDC.toLowerCase() ? 6 : decimals;
        return success({
          account: r.account, token: r.token, to: r.to, amount: r.amount.toString(),
          ...(shownDecimals !== undefined ? { amountFormatted: formatUnits(r.amount, shownDecimals) } : {}),
          message: 'Emergency withdrawal executed to the registered emergency address.',
        }, { txHash: r.txHash });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* keep the original result */ }
      }
    },
  );

  // ── azeth_cancel_emergency_withdrawal ──
  server.registerTool(
    'azeth_cancel_emergency_withdrawal',
    {
      description: [
        'OWNER tool: cancel a started emergency withdrawal (GuardianModule.cancelEmergencyWithdraw). Nothing moves.',
        '',
        'Example: { }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        smartAccount: z.string().optional().describe(ACCOUNT_DESCRIPTION),
      }),
    },
    async (args) => {
      let client;
      try {
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        const r = await client.cancelEmergencyWithdrawal(account);
        return success({ account: r.account, token: r.token, message: 'Emergency withdrawal cancelled; nothing moved.' }, { txHash: r.txHash });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* keep the original result */ }
      }
    },
  );

  // ── azeth_release_payment_slots ──
  server.registerTool(
    'azeth_release_payment_slots',
    {
      description: [
        'OWNER tool: release the unused slots of EXPIRED payment-slot batches (GuardianModule.releasePaymentSlots), which',
        'takes their amount off the 24-hour window. A batch is reserved when the account pays an ordinary x402 seller and',
        'counts in full from the reservation; it can be released only after it expires (at most one hour). Used slots',
        'stay counted. Without batchId: releases every expired batch among the recent ones and lists the ones not yet',
        'expired. With batchId: only that batch; a batch that has not expired is refused with its expiry (nothing sent).',
        'Room freed: only while the reservation\'s hour is still in the 24-hour window (later the release frees $0).',
        'Payments release expired batches automatically when they need the room (reported in their result).',
        '',
        'Example: { }   Example: { "batchId": "3" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        smartAccount: z.string().optional().describe(ACCOUNT_DESCRIPTION),
        batchId: z.string().regex(/^\d+$/).optional().describe('Release only this batch (see paymentSlotBatches in azeth_get_guardrails).'),
      }),
    },
    async (args) => {
      let client;
      try {
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        const r = await client.releasePaymentBatches({ account, ...(args.batchId ? { batchId: BigInt(args.batchId) } : {}) });
        const txHashes = r.released.flatMap((b) => b.txHashes);
        return success({
          account: r.account,
          released: r.released.map((b) => ({
            batchId: b.batchId.toString(), txHashes: b.txHashes, unusedSlots: b.unusedSlots.toString(), freedUSD: formatUSD(b.freedUSD),
          })),
          notExpired: r.notExpired.map((b) => ({ batchId: b.batchId.toString(), status: b.status, expiresAt: safeIso(b.expiry) })),
          message: r.released.length > 0
            ? `Released ${r.released.length} expired batch(es).`
            : r.notExpired.length > 0
              ? 'Nothing to release yet: the batches listed under notExpired can be released after their expiry.'
              : 'Nothing to release: no expired batch with unchecked slots.',
        }, txHashes.length > 0 ? { txHash: txHashes[txHashes.length - 1] } : undefined);
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* keep the original result */ }
      }
    },
  );
}
