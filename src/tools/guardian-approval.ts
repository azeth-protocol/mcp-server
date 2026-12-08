import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createClient } from '../utils/client.js';
import { success, error, handleError, formatUSD } from '../utils/response.js';
import { AzethError } from '@azeth/common';
import {
  tryParseGuardianResponse,
  getPendingApproval,
  combineCosignedSignature,
  type GuardianRequestReview,
  type InboxGuardianRequest,
} from '@azeth/sdk';

/** The guardian's check of a request in plain fields (decoded from the operation, not from the requester's text). */
function presentReview(review: GuardianRequestReview): Record<string, unknown> {
  const a = review.action;
  return {
    account: review.account,
    verified: review.verified,
    ...(review.problems.length > 0 ? { problems: review.problems } : {}),
    ...(a ? {
      action: {
        kind: a.kind,
        ...(a.recipient ? { recipient: a.recipient } : {}),
        ...(a.token ? { token: a.token } : {}),
        ...(a.amount !== undefined ? { amount: a.amount.toString() } : {}),
        ...(a.amountFormatted ? { amountFormatted: a.amountFormatted } : {}),
        ...(review.usdValue !== undefined ? { usdValue: formatUSD(review.usdValue) } : {}),
        target: a.target,
      },
    } : {}),
    ...(review.validUntil !== undefined ? { validUntil: new Date(Number(review.validUntil) * 1000).toISOString() } : {}),
    userOpHash: review.userOpHash,
  };
}

function presentRequest(r: InboxGuardianRequest): Record<string, unknown> {
  return {
    requestId: r.request.requestId,
    from: r.from,
    ...presentReview(r.review),
    reason: r.request.reason,
    requesterDescription: r.request.operation.description,
    limits: r.request.limits,
    expiresAt: r.request.expiresAt,
    ...(r.answered ? { answered: r.answered } : {}),
  };
}

/** Register guardian approval MCP tools: azeth_guardian_approve, azeth_guardian_status */
export function registerGuardianApprovalTools(server: McpServer): void {
  // ──────────────────────────────────────────────
  // azeth_guardian_approve
  // ──────────────────────────────────────────────
  server.registerTool(
    'azeth_guardian_approve',
    {
      description: [
        'GUARDIAN tool: review and approve or reject co-signature requests from accounts you guard.',
        '',
        'When an account\'s operation needs its guardian (above the per-payment cap or the 24-hour limit but inside the',
        'guardian tier, a whitelist addition, a stale price), the owner\'s tools send the guardian a request over XMTP that',
        'carries the complete operation. This tool checks each request BEFORE anything is signed: it recomputes the hash',
        'from the operation, decodes what the operation does (recipient, amount, token; dollar value from the',
        'GuardianModule), checks the operation is still valid, that your key is the account\'s guardian on-chain and is',
        'not its owner, and that the request came from the account\'s owner. Only a verified request can be approved.',
        '',
        'Three modes:',
        '  1. No request_id: lists open requests with the decoded action and "verified" (plus problems, if any)',
        '  2. request_id + decision "approve": signs the verified operation hash with the guardian key and sends it back',
        '  3. request_id + decision "reject": sends a rejection with an optional reason (nothing is signed)',
        '',
        'Key: AZETH_GUARDIAN_KEY when it is the account\'s guardian, else this process\'s own key (AZETH_PRIVATE_KEY) when',
        'that is. Requests arrive at the XMTP inbox of this process\'s own key, so run the guardian with its guardian key as',
        'AZETH_PRIVATE_KEY (a key that owns other accounts may guard this one).',
        '',
        'Example (list): { }',
        'Example (approve): { "request_id": "abc-123", "decision": "approve" }',
        'Example (reject): { "request_id": "abc-123", "decision": "reject", "reason": "Amount too high" }',
      ].join('\n'),
      inputSchema: z.object({
        request_id: z.string().optional().describe(
          'The request ID to approve or reject. If omitted, lists the open guardian approval requests in your XMTP inbox.',
        ),
        decision: z.enum(['approve', 'reject']).optional().describe(
          'Decision: "approve" to co-sign the operation, "reject" to deny it. Required when request_id is provided.',
        ),
        reason: z.string().max(500).optional().describe(
          'Optional reason for rejection. Only used when decision is "reject".',
        ),
        include_closed: z.boolean().optional().describe('List also answered and expired requests (default false).'),
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").'),
      }),
    },
    async (args) => {
      let client;
      try {
        client = await createClient(args.chain);

        if (!args.request_id) {
          // ── Mode 1: list requests with the guardian's own check of each ──
          const all = await client.listGuardianRequests();
          const nowSec = BigInt(Math.floor(Date.now() / 1000));
          const shown = all.filter((r) => args.include_closed || (!r.answered && !(r.review.validUntil !== undefined && r.review.validUntil <= nowSec)));
          return success({
            message: shown.length === 0
              ? 'No open guardian approval requests found.'
              : `Found ${shown.length} guardian approval request(s). Approve only what you checked: "action" is decoded from the operation itself.`,
            pendingCount: shown.length,
            requests: shown.map((r) => presentRequest(r)),
            ...(shown.length > 0 ? { hint: 'To approve: { "request_id": "<id>", "decision": "approve" }. To reject: { "request_id": "<id>", "decision": "reject", "reason": "..." }' } : {}),
          });
        }

        if (!args.decision) {
          return error(
            'INVALID_INPUT',
            'When request_id is provided, decision ("approve" or "reject") is required.',
          );
        }

        if (args.decision === 'approve') {
          const r = await client.approveGuardianRequest(args.request_id);
          return success({
            message: `Approved guardian request "${args.request_id}". The guardian signature was sent to ${r.sentTo} over XMTP; the owner completes it with azeth_guardian_status.`,
            requestId: args.request_id,
            decision: 'approved',
            ...presentReview(r.review),
            sentTo: r.sentTo,
          });
        }
        const r = await client.rejectGuardianRequest(args.request_id, args.reason);
        return success({
          message: `Rejected guardian request "${args.request_id}".${args.reason ? ` Reason: ${args.reason}` : ''}`,
          requestId: args.request_id,
          decision: 'rejected',
          reason: args.reason ?? 'No reason provided',
          ...presentReview(r.review),
          sentTo: r.sentTo,
        });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* prevent destroy from masking the original error */ }
      }
    },
  );

  // ──────────────────────────────────────────────
  // azeth_guardian_status
  // ──────────────────────────────────────────────
  server.registerTool(
    'azeth_guardian_status',
    {
      description: [
        'OWNER tool: check and complete a guardian approval request.',
        '',
        'Use this when: azeth_transfer or a whitelist tool returned "waiting_for_guardian" with a request_id. When the',
        'guardian has approved, this tool checks the returned signature against the account\'s guardian on-chain,',
        'simulates the co-signed operation and sends it (the same pre-flight as every operation: nothing is sent when it',
        'would fail).',
        '',
        'Status outcomes:',
        '  - "submitted": the guardian approved and the operation is on-chain (txHash).',
        '  - "pending": the guardian has not answered yet. Nothing was sent. Check again later.',
        '  - "rejected": the guardian rejected (with a reason). Nothing was sent.',
        '  - "expired": the request expired (about 23 minutes) or another operation of the account was sent meanwhile.',
        '    Repeat the original operation to send a new request.',
        '',
        'Requests are stored in AZETH_GUARDIAN_REQUEST_DIR (default ~/.azeth/guardian-requests) and survive restarts.',
        '',
        'Returns: Current status and relevant details.',
        '',
        'Example: { "request_id": "abc-123" }',
      ].join('\n'),
      inputSchema: z.object({
        request_id: z.string().describe('The guardian approval request ID returned by a previous operation.'),
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").'),
      }),
    },
    async (args) => {
      let client;
      try {
        // Requests sent by the tools are stored persistently: complete them (send once approved)
        client = await createClient(args.chain);
        try {
          const r = await client.completeGuardianCosignature(args.request_id);
          switch (r.status) {
            case 'submitted':
              return success({
                requestId: r.requestId, status: 'submitted', account: r.account, operation: r.operation, txHash: r.txHash,
                message: 'The guardian approved; the co-signed operation was checked (simulated) and sent. It is on-chain.',
              }, { txHash: r.txHash });
            case 'waiting':
              return success({
                requestId: r.requestId, status: 'pending', account: r.account, guardian: r.guardian, operation: r.operation, expiresAt: r.expiresAt,
                message: 'The guardian has not answered yet. Nothing was sent. Check again later (the guardian uses azeth_guardian_approve).',
              });
            case 'rejected':
              return success({
                requestId: r.requestId, status: 'rejected', account: r.account, operation: r.operation, reason: r.reason,
                message: `The guardian rejected the request.${r.reason ? ` Reason: ${r.reason}` : ''} Nothing was sent.`,
              });
            case 'expired':
              return success({
                requestId: r.requestId, status: 'expired', account: r.account, operation: r.operation, reason: r.reason,
                message: `The request can no longer be completed: ${r.reason}. Nothing was sent.`,
              });
          }
        } catch (completeErr) {
          const notStored = completeErr instanceof AzethError && completeErr.code === 'INVALID_INPUT'
            && /No guardian request/.test(completeErr.message);
          if (!notStored) return handleError(completeErr);
          // Not a stored request: fall through to the in-process store of requestGuardianApproval()
        }

        // Check in-memory pending approvals store first
        const pending = getPendingApproval(args.request_id);

        if (!pending) {
          return error(
            'SERVICE_NOT_FOUND',
            `No guardian approval request found with ID "${args.request_id}". ` +
            'The request may have been made in a different process or session.',
            'Guardian approval state is stored in-memory per process. If the MCP server restarted, the request state is lost. Retry the original operation.',
          );
        }

        if (pending.status === 'expired') {
          return success({
            requestId: args.request_id,
            status: 'expired',
            message: 'Request expired after 5 minutes. Retry your original operation to send a new approval request.',
            operation: pending.operation,
          });
        }

        if (pending.status === 'approved') {
          const combinedSignature = combineCosignedSignature(pending.ownerSignature, pending.guardianSignature!);
          return success({
            requestId: args.request_id,
            status: 'approved',
            message: 'Guardian approved! Retry your original operation — it will succeed with the guardian co-signature.',
            guardianSignature: pending.guardianSignature,
            combinedSignature,
            operation: pending.operation,
          });
        }

        if (pending.status === 'rejected') {
          return success({
            requestId: args.request_id,
            status: 'rejected',
            message: `Guardian rejected the request.${pending.rejectionReason ? ` Reason: ${pending.rejectionReason}` : ''}`,
            reason: pending.rejectionReason,
            operation: pending.operation,
          });
        }

        // Status is 'pending' — check XMTP for new response

        const messages = await client.getMessages(pending.guardianAddress, 20);
        for (const msg of messages) {
          if (msg.timestamp < pending.createdAt) continue;

          const parsed = tryParseGuardianResponse(msg.content);
          if (parsed && parsed.requestId === args.request_id) {
            if (parsed.decision === 'approved' && parsed.signature) {
              pending.status = 'approved';
              pending.guardianSignature = parsed.signature;
              const combinedSignature = combineCosignedSignature(pending.ownerSignature, parsed.signature);

              return success({
                requestId: args.request_id,
                status: 'approved',
                message: 'Guardian approved! Retry your original operation — it will succeed with the guardian co-signature.',
                guardianSignature: parsed.signature,
                combinedSignature,
                operation: pending.operation,
              });
            } else {
              pending.status = 'rejected';
              pending.rejectionReason = parsed.reason;

              return success({
                requestId: args.request_id,
                status: 'rejected',
                message: `Guardian rejected the request.${parsed.reason ? ` Reason: ${parsed.reason}` : ''}`,
                reason: parsed.reason,
                operation: pending.operation,
              });
            }
          }
        }

        // No response yet
        return success({
          requestId: args.request_id,
          status: 'pending',
          message: 'Guardian has not responded yet. Check again later.',
          guardianAddress: pending.guardianAddress,
          operation: pending.operation,
          expiresAt: new Date(pending.expiresAt).toISOString(),
        });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch { /* prevent destroy from masking the original error */ }
      }
    },
  );
}
