import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AZETH_CONTRACTS, AzethError, RPC_ENV_KEYS, SUPPORTED_CHAINS, TOKENS, resolveViemChain, type SupportedChainName } from '@azeth/common';
import {
  createGuardianContext,
  getPendingGuardrailChanges,
  guardianEvacuate,
  vetoGuardrailChange,
} from '@azeth/sdk';
import { createPublicClient, formatUnits, http } from 'viem';
import { resolveChain, validateAddress } from '../utils/client.js';
import { success, error, handleError, formatUSD } from '../utils/response.js';

const CHAIN_DESCRIPTION = 'Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases).';
const NATIVE = '0x0000000000000000000000000000000000000000' as const;

/** Build the guardian's clients (the key is never logged, never echoed).
 *
 *  Key: AZETH_GUARDIAN_KEY when set, otherwise this process's own key (AZETH_PRIVATE_KEY) — a guardian that also runs
 *  its own identity with one key can guard other accounts with it. The SDK then checks on-chain that the key is the
 *  TARGET account's guardian and refuses when it is the target account's owner (nothing is sent in either case). */
export function guardianContextFromEnv(chain: SupportedChainName): ReturnType<typeof createGuardianContext> & { keySource: 'AZETH_GUARDIAN_KEY' | 'AZETH_PRIVATE_KEY' } {
  const explicit = process.env['AZETH_GUARDIAN_KEY']?.trim();
  const own = process.env['AZETH_PRIVATE_KEY']?.trim();
  const keySource = explicit ? 'AZETH_GUARDIAN_KEY' : 'AZETH_PRIVATE_KEY';
  const guardianKey = explicit || own;
  if (!guardianKey) {
    throw new AzethError(
      'No key: set AZETH_GUARDIAN_KEY (or AZETH_PRIVATE_KEY when this process\'s own key is the guardian). Guardian actions are direct calls signed by the guardian\'s key.',
      'UNAUTHORIZED',
    );
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(guardianKey)) {
    throw new AzethError(`${keySource} is malformed. Must be 0x-prefixed followed by 64 hex characters.`, 'UNAUTHORIZED');
  }
  return {
    ...createGuardianContext({ chain, guardianKey: guardianKey as `0x${string}`, rpcUrl: process.env[RPC_ENV_KEYS[chain]] }),
    keySource,
  };
}

/** Resolve "ETH"/"native", "USDC" or an address to a token address for evacuation. */
export function resolveEvacuationToken(token: string, chain: SupportedChainName): `0x${string}` | null {
  const t = token.trim();
  if (/^(eth|native)$/i.test(t)) return NATIVE;
  if (/^usdc$/i.test(t)) return TOKENS[chain].USDC;
  if (validateAddress(t)) return t as `0x${string}`;
  return null;
}

/** Register the guardian's own tools: azeth_guardian_veto, azeth_guardian_evacuate, azeth_guardian_watch */
export function registerGuardianActionTools(server: McpServer): void {
  server.registerTool(
    'azeth_guardian_veto',
    {
      description: [
        'GUARDIAN tool: veto a pending guardrail change of an account you guard (GuardianModule.vetoGuardrailChange).',
        '',
        'Use this when: azeth_guardian_watch reports a pending change you did not approve (higher limits, a new guardian,',
        'a new emergency address). Works during the 24-hour delay and after it, until the owner executes the change.',
        '',
        'Signed by the guardian key: AZETH_GUARDIAN_KEY, or this process\'s own key when that is the account\'s guardian. Refused',
        'when the key is not the account\'s guardian or is the account\'s owner. A direct transaction: the guardian pays its own',
        'gas, no bundler, no UserOperation. Simulated first; nothing is sent if it would fail.',
        '',
        'Example: { "account": "0x1234...abcd" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        account: z.string().describe('The smart account whose pending change to veto (0x address).'),
      }),
    },
    async (args) => {
      if (!validateAddress(args.account)) return error('INVALID_INPUT', `Invalid account address: "${args.account}".`);
      try {
        const chain = resolveChain(args.chain);
        const ctx = guardianContextFromEnv(chain);
        const r = await vetoGuardrailChange(ctx, args.account as `0x${string}`);
        return success({ account: r.account, vetoedChangeHash: r.changeHash, guardian: ctx.guardian, message: 'Pending guardrail change vetoed.' }, { txHash: r.txHash });
      } catch (err) {
        return handleError(err);
      }
    },
  );

  server.registerTool(
    'azeth_guardian_evacuate',
    {
      description: [
        'GUARDIAN tool: move an account\'s WHOLE balance of one token to its registered emergency address, immediately',
        '(PaymentAgreementModule.guardianEvacuate). No limits, no timelock, works even when price feeds are down;',
        'outstanding payment slots are voided first.',
        '',
        'Use this when: the owner key may be compromised. Run once per token ("ETH"/native, "USDC", or a token address).',
        'The destination is fixed on-chain (emergencyWithdrawTo); this tool cannot send anywhere else.',
        '',
        'Signed by the guardian key: AZETH_GUARDIAN_KEY, or this process\'s own key when that is the account\'s guardian.',
        'Refused when the key is not the account\'s guardian or is its owner. A direct transaction paid by the guardian. Simulated first.',
        '',
        'Example: { "account": "0x1234...abcd", "token": "USDC" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        account: z.string().describe('The smart account to evacuate (0x address).'),
        token: z.string().describe('"ETH" (native), "USDC", or a token contract address.'),
      }),
    },
    async (args) => {
      if (!validateAddress(args.account)) return error('INVALID_INPUT', `Invalid account address: "${args.account}".`);
      try {
        const chain = resolveChain(args.chain);
        const token = resolveEvacuationToken(args.token, chain);
        if (!token) return error('INVALID_INPUT', `Unknown token "${args.token}".`, 'Use "ETH", "USDC", or a token contract address.');
        const ctx = guardianContextFromEnv(chain);
        const r = await guardianEvacuate(ctx, args.account as `0x${string}`, token);
        const decimals = token === NATIVE ? 18 : token.toLowerCase() === TOKENS[chain].USDC.toLowerCase() ? 6 : undefined;
        return success({
          account: r.account, token: r.token, to: r.to, amount: r.amount.toString(),
          ...(decimals !== undefined ? { amountFormatted: formatUnits(r.amount, decimals) } : {}),
          message: r.amount === 0n ? 'Nothing to evacuate (zero balance); outstanding payment slots were voided.' : 'Evacuated to the registered emergency address.',
        }, { txHash: r.txHash });
      } catch (err) {
        return handleError(err);
      }
    },
  );

  server.registerTool(
    'azeth_guardian_watch',
    {
      description: [
        'GUARDIAN tool: report pending guardrail changes for a list of accounts (read-only).',
        '',
        'Use this when: you guard accounts and must veto unwanted changes within their 24-hour delay. For each account',
        'with a pending change: status ("waiting" / "executable" / "expired"), time left, the current and proposed',
        'limits, and which fields loosen or redirect control. Accounts without a pending change are listed under',
        '"clear". Call it periodically (e.g. hourly); veto with azeth_guardian_veto. Needs no key.',
        '',
        'Example: { "accounts": ["0x1234...abcd", "0x5678...ef01"] }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        accounts: z.array(z.string()).min(1).max(50).describe('Smart account addresses to check (max 50).'),
        lookbackBlocks: z.coerce.number().int().min(0).max(1_000_000).optional()
          .describe('Blocks to scan for the proposal (to decode the proposed values). Default 50000; 0 = skip.'),
      }),
    },
    async (args) => {
      const bad = args.accounts.find((a) => !validateAddress(a));
      if (bad) return error('INVALID_INPUT', `Invalid account address: "${bad}".`);
      try {
        const chain = resolveChain(args.chain);
        const publicClient = createPublicClient({ chain: resolveViemChain(chain), transport: http(process.env[RPC_ENV_KEYS[chain]] ?? SUPPORTED_CHAINS[chain].rpcDefault) });
        const accounts = args.accounts.map((a) => a as `0x${string}`);
        const changes = await getPendingGuardrailChanges(
          publicClient as never, AZETH_CONTRACTS[chain].guardianModule, accounts,
          args.lookbackBlocks !== undefined ? { lookbackBlocks: BigInt(args.lookbackBlocks) } : undefined,
        );
        const fmt = (g: { maxTxAmountUSD: bigint; dailySpendLimitUSD: bigint; guardianMaxTxAmountUSD: bigint; guardianDailySpendLimitUSD: bigint; guardian: string; emergencyWithdrawTo: string }) => ({
          maxTxAmountUSD: formatUSD(g.maxTxAmountUSD), dailySpendLimitUSD: formatUSD(g.dailySpendLimitUSD),
          guardianMaxTxAmountUSD: formatUSD(g.guardianMaxTxAmountUSD), guardianDailySpendLimitUSD: formatUSD(g.guardianDailySpendLimitUSD),
          guardian: g.guardian, emergencyWithdrawTo: g.emergencyWithdrawTo,
        });
        const pendingSet = new Set(changes.map((c) => c.account.toLowerCase()));
        return success({
          pending: changes.map((c) => ({
            account: c.account,
            status: c.status,
            executeAfter: new Date(Number(c.executeAfter) * 1000).toISOString(),
            timeLeft: c.status === 'waiting' ? `${Math.ceil(Number(c.secondsUntilExecutable) / 60)} minutes` : c.status === 'executable' ? 'the owner can execute it now — veto immediately if unwanted' : 'expired (cannot be executed)',
            changeHash: c.changeHash,
            current: fmt(c.current),
            proposed: c.proposed ? fmt(c.proposed) : null,
            loosens: c.loosens,
            ...(c.proposed ? {} : { note: 'Proposed values not found in the scanned blocks; only the change hash is known.' }),
          })),
          clear: accounts.filter((a) => !pendingSet.has(a.toLowerCase())),
          ...(changes.some((c) => c.status !== 'expired') ? { action: 'Veto unwanted changes with azeth_guardian_veto (signed by AZETH_GUARDIAN_KEY, or by this process\'s own key when it is the guardian).' } : {}),
        });
      } catch (err) {
        return handleError(err);
      }
    },
  );
}
