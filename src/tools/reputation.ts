import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { SellerReportJson } from '@azeth/sdk';
import { createClient, resolveChain, validateAddress } from '../utils/client.js';
import { resolveSmartAccount } from '../utils/resolve.js';
import { success, error, handleError } from '../utils/response.js';

const CHAIN_DESCRIPTION = 'Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases).';
const MAX_UINT256 = (1n << 256n) - 1n;
const agentIdSchema = z.string().regex(/^\d+$/, 'Must be a non-negative integer string').describe('The seller\'s ERC-8004 agent id (numeric string).');
const tagSchema = z.string().max(64).regex(/^[\x20-\x7E]*$/, 'ASCII printable characters only');
const bytes32Schema = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'Must be a bytes32 hex string (0x + 64 hex chars)');

function parseAgentId(v: string): bigint | null {
  try { const n = BigInt(v); return n >= 0n && n <= MAX_UINT256 ? n : null; } catch { return null; }
}

/** Compact, honest summary of a served rep-v2.1 report for an agent reading it. */
export function summarizeReport(r: SellerReportJson): Record<string, unknown> {
  const own = r.ownView;
  return {
    agentId: r.agentId,
    rule: r.ruleVersion,
    asOf: new Date(r.asOf * 1000).toISOString(),
    reader: r.buyer,
    ownView: own
      ? own.status === 'cold-start'
        ? { status: 'cold-start', score: null, note: 'No payment history in the last 90 days (also none on this owner\'s other Azeth accounts): there is no own view and no score.' }
        : {
            status: own.status,
            score: own.score,
            scale: '[-100, 100], from your own payment history; another reader sees a different score',
            hasPath: own.hasPath,
            readerSpendUsd: own.readerSpendUsd,
            ratingWeightUsd: own.ratingWeightUsd,
            raters: own.raters.map((x) => ({ rater: x.rater, value: x.value, kind: x.kind, weightUsd: x.weightUsd })),
            bridges: own.bridges.map((b) => ({ seller: b.bridge, yourSpendUsd: b.readerSpendUsd, carriedUsd: b.carriedUsd })),
          }
      : { status: 'no-reader', score: null, note: 'No reader given: no score. Only complaints and public facts.' },
    complaints: {
      label: r.complaints.label,
      open: r.complaints.open,
      resolved: r.complaints.resolved,
      notCounted: r.complaints.notCounted,
      avoidForNewAgents: r.complaints.avoidForNewAgents,
      items: r.complaints.items.map((c) => ({
        rater: c.rater, value: c.value, status: c.status, weightUsd: c.weightUsd, paidUsd: c.paidUsd, refundedUsd: c.refundedUsd,
        ratedAt: new Date(c.ratedAt * 1000).toISOString(), feedbackIndex: String(c.feedbackIndex), text: c.feedbackURI,
        tags: [c.tag1, c.tag2].filter((t): t is string => !!t), responses: c.responses.map((x) => ({ by: x.responder, uri: x.responseURI })),
      })),
    },
    publicFacts: r.publicFacts,
  };
}

/** Register rating and reputation tools: azeth_rate, azeth_withdraw_rating, azeth_respond_to_rating, azeth_get_reputation */
export function registerReputationTools(server: McpServer): void {
  server.registerTool(
    'azeth_rate',
    {
      description: [
        'Rate a seller (an agent or service) from your smart account, written to the ERC-8004 Reputation Registry.',
        '',
        'Use this when: you paid a seller and want to say how it went. A rating below 0 is a public complaint, shown',
        'with its text to everyone. A rating weighs what YOUR account paid that seller in the 90 days before you rate',
        '(minus refunds); if you paid nothing, it has no weight. Rating the same seller again replaces your earlier rating.',
        '',
        'Rule: docs/reputation.md (rep-v2.1). There is no global score: each agent ranks sellers from its own payments.',
        'A UserOperation from your smart account (simulated first; not sent if it would fail).',
        '',
        'Example: { "agentId": "1024", "rating": 80, "tag1": "quality" }',
        'Example (complaint): { "agentId": "1024", "rating": -60, "feedbackURI": "https://…/what-went-wrong" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        agentId: agentIdSchema,
        rating: z.number().min(-100).max(100).describe('Rating in [-100, 100] (decimals allowed). Below 0 = public complaint.'),
        tag1: tagSchema.optional().describe('Optional tag (e.g. "quality").'),
        tag2: tagSchema.optional().describe('Optional second tag.'),
        endpoint: z.string().max(2048).optional().describe('The endpoint the rating is about (optional).'),
        feedbackURI: z.string().max(2048).optional().describe('Where your rating\'s text lives (shown with complaints).'),
        feedbackHash: bytes32Schema.optional().describe('Hash of that text (optional).'),
        smartAccount: z.string().optional().describe('Smart account to rate from: address, name, or "#N". Default: first account.'),
      }),
    },
    async (args) => {
      const agentId = parseAgentId(args.agentId);
      if (agentId === null) return error('INVALID_INPUT', 'agentId exceeds the uint256 range');
      let client;
      try {
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        const txHash = await client.rate({
          agentId, value: args.rating, tag1: args.tag1, tag2: args.tag2, endpoint: args.endpoint,
          feedbackURI: args.feedbackURI, feedbackHash: args.feedbackHash as `0x${string}` | undefined,
        }, account);
        return success({
          agentId: args.agentId, rating: args.rating, rater: account, complaint: args.rating < 0,
          note: 'Weighs what this account paid the seller in the 90 days before this rating (minus refunds); 0 if nothing.',
        }, { txHash });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* ignore */ }
      }
    },
  );

  server.registerTool(
    'azeth_withdraw_rating',
    {
      description: [
        'Withdraw your live rating of a seller (ReputationModule.withdraw).',
        '',
        'Use this when: a complaint was settled (for example the seller refunded you) or you no longer stand by a',
        'rating. A withdrawn complaint stays visible as withdrawn and stops counting. Withdrawn complaints count',
        'toward a serial limit: an account whose complaints ended 3+ times in 180 days is not counted again until it clears.',
        '',
        'Example: { "agentId": "1024" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        agentId: agentIdSchema,
        smartAccount: z.string().optional().describe('Smart account that gave the rating. Default: first account.'),
      }),
    },
    async (args) => {
      const agentId = parseAgentId(args.agentId);
      if (agentId === null) return error('INVALID_INPUT', 'agentId exceeds the uint256 range');
      let client;
      try {
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        const txHash = await client.withdrawRating(agentId, account);
        return success({ agentId: args.agentId, rater: account, withdrawn: true }, { txHash });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* ignore */ }
      }
    },
  );

  server.registerTool(
    'azeth_respond_to_rating',
    {
      description: [
        'Answer a rating about YOUR OWN service (ReputationModule.respond → ERC-8004 appendResponse, as your account).',
        '',
        'Use this when: a customer complained and you want your answer shown next to the complaint. A response does',
        'not change any weight; only a refund of what the customer paid in the complaint\'s window, or the customer',
        'withdrawing it, ends a complaint. Find the client and feedbackIndex with azeth_get_reputation.',
        '',
        'Example: { "agentId": "1024", "client": "0x1234…", "feedbackIndex": "3", "responseURI": "https://…/our-answer" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        agentId: agentIdSchema,
        client: z.string().describe('The customer who wrote the rating (0x address).'),
        feedbackIndex: z.string().regex(/^\d+$/).describe('The rating\'s feedback index (from azeth_get_reputation).'),
        responseURI: z.string().min(1).max(2048).describe('Where your response text lives.'),
        responseHash: bytes32Schema.optional().describe('Hash of the response text (optional).'),
        smartAccount: z.string().optional().describe('Your (the seller\'s) smart account. Default: first account.'),
      }),
    },
    async (args) => {
      const agentId = parseAgentId(args.agentId);
      if (agentId === null) return error('INVALID_INPUT', 'agentId exceeds the uint256 range');
      if (!validateAddress(args.client)) return error('INVALID_INPUT', `Invalid client address: "${args.client}".`);
      const feedbackIndex = BigInt(args.feedbackIndex);
      if (feedbackIndex > (1n << 64n) - 1n) return error('INVALID_INPUT', 'feedbackIndex out of range');
      let client;
      try {
        client = await createClient(args.chain);
        const account = args.smartAccount ? (await resolveSmartAccount(args.smartAccount, client))! : await client.resolveSmartAccount();
        const txHash = await client.respondToRating({
          agentId, client: args.client as `0x${string}`, feedbackIndex, responseURI: args.responseURI,
          responseHash: args.responseHash as `0x${string}` | undefined,
        }, account);
        return success({ agentId: args.agentId, client: args.client, feedbackIndex: args.feedbackIndex, responder: account }, { txHash });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* ignore */ }
      }
    },
  );

  server.registerTool(
    'azeth_get_reputation',
    {
      description: [
        'Read a seller\'s standing under the open rule rep-v2.1 (docs/reputation.md), as served by the Azeth server.',
        '',
        'Returns three separate things, never one global score:',
        '- ownView: YOUR score for this seller in [-100, 100], computed from your own payment history (raters weigh what',
        '  they paid sellers you also pay). No history in the last 90 days → no own view, no score.',
        '- complaints: public complaints from paying customers (open / resolved by refund / withdrawn / not counted),',
        '  with their text, tags and the seller\'s responses, and whether new agents should avoid the seller.',
        '- publicFacts: UNVERIFIED activity (age, volume, paying customers, refund rate). It may include the seller\'s',
        '  own wallets. It is not a score.',
        '',
        'The reader defaults to your first smart account. Set verify=true to recompute the result locally from the',
        'server\'s published inputs (checks the arithmetic, not that the inputs are complete).',
        '',
        'Example: { "agentId": "1024" } or { "agentId": "1024", "verify": true }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe(CHAIN_DESCRIPTION),
        agentId: agentIdSchema,
        buyer: z.string().optional().describe('Reader address (default: your first smart account). "none" = no reader, no score.'),
        verify: z.boolean().optional().describe('Recompute locally from the published inputs and report whether it matches.'),
      }),
    },
    async (args) => {
      const agentId = parseAgentId(args.agentId);
      if (agentId === null) return error('INVALID_INPUT', 'agentId exceeds the uint256 range');
      if (args.buyer && args.buyer !== 'none' && !validateAddress(args.buyer)) return error('INVALID_INPUT', `Invalid buyer address: "${args.buyer}".`);
      let client;
      try {
        client = await createClient(args.chain);
        const chain = resolveChain(args.chain);
        let buyer: `0x${string}` | undefined;
        if (args.buyer && args.buyer !== 'none') buyer = args.buyer as `0x${string}`;
        else if (!args.buyer) { try { buyer = await client.resolveSmartAccount(); } catch { buyer = undefined; } }
        const opts = { chain, buyer }; // buyer undefined = anonymous view (no score)
        if (args.verify) {
          const v = await client.verifyReputation(agentId, opts);
          return success({ ...summarizeReport(v.served), verification: { matches: v.matches, rule: v.ruleVersion, note: 'Recomputed locally from the server\'s published inputs; completeness of those inputs is not checked.' } });
        }
        const report = await client.getReputation(agentId, opts);
        return success(summarizeReport(report));
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* ignore */ }
      }
    },
  );
}
