# @azeth/mcp-server

<a href="https://glama.ai/mcp/servers/@azeth-protocol/mcp-azeth">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/@azeth-protocol/mcp-azeth/badge" alt="mcp-azeth MCP server" />
</a>

[![npm](https://img.shields.io/npm/v/@azeth/mcp-server)](https://www.npmjs.com/package/@azeth/mcp-server)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

MCP (Model Context Protocol) server for Azeth. Azeth gives an AI agent an account whose spending limits are enforced by the contract, and tells it which sellers to trust using only evidence anyone can check, never a score that can be bought.

The server provides 45 tools: create accounts with limits, read and change the limits, start or cancel an emergency withdrawal, pay x402 sellers (with a pre-flight check before sending) and release unused payment slots, discover services, rate sellers and read their standing, act as a guardian (veto, evacuation, a watcher for pending changes, approving single operations without sharing keys), manage recurring payment agreements, and exchange XMTP messages.

Version 0.3 is a breaking release for the v2.0 contracts and runs on testnets only. Read [Status of version 0.3.1](#status-of-version-031) and [The guarantee and its riders](#the-guarantee-and-its-riders) before you fund an account.

## Setup

### Install

```bash
npm install -g @azeth/mcp-server@0.3.1
```

### Claude Code

```bash
claude mcp add azeth -- azeth-mcp
```

### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "azeth": {
      "command": "azeth-mcp",
      "env": {
        "AZETH_CHAIN": "baseSepolia",
        "PIMLICO_API_KEY": "your-pimlico-api-key"
      }
    }
  }
}
```

Then ask: *"Create me a smart account called PriceFeedBot, with guardian 0x... and emergency address 0x..."*. Give two different addresses that are not the owner key; without them the account is created unprotected.

### Keys and protection

- If `AZETH_PRIVATE_KEY` is not set, the server generates an owner key and saves it at `~/.azeth/key` (file mode 0600). To use your own key, set `AZETH_PRIVATE_KEY`.
- An account is protected only if its guardian and its emergency address are separate from the owner key and from each other. `azeth_create_account` takes the guardian from its `guardian` argument, else from `AZETH_GUARDIAN_KEY`, else the owner; and the emergency address from `emergencyWithdrawTo`, else from `AZETH_EMERGENCY_ADDRESS`, else the owner. When either falls back to the owner, the account is created and the tools label it `unprotected`: the owner key alone can then move all funds.
- Keeping `AZETH_GUARDIAN_KEY` in the same environment as the owner key, with `AZETH_GUARDIAN_AUTO_SIGN=true`, lets one process co-sign above the caps. Someone who takes over that process has both keys. For real protection the guardian key belongs on a different machine.

### Bundler and hosted server

State-changing account operations need an ERC-4337 bundler. The server uses the per-chain `AZETH_BUNDLER_URL_<CHAIN>` if set, else `AZETH_BUNDLER_URL` when the tool call is for the default chain, else a Pimlico URL built from `PIMLICO_API_KEY`, else the bundler proxy of the Azeth server (`AZETH_SERVER_URL`, default `https://api.azeth.ai`). The Azeth server also relays gasless account creation; when the relay is unreachable, creation falls back to a direct transaction paid by the owner key, which then needs native currency for gas.

Transfers through a hosted bundler (Pimlico) have been run live on Base Sepolia, Ethereum Sepolia and Arc testnet. The hosted Azeth server and gasless account creation are not verified for this generation; set `PIMLICO_API_KEY` or `AZETH_BUNDLER_URL` to use a bundler directly. The hosted server does not serve Arc testnet.

## Environment Variables

All are optional.

| Variable | Description |
|---|---|
| `AZETH_PRIVATE_KEY` | Account owner's private key. Generated and saved to `~/.azeth/key` if not set. |
| `AZETH_CHAIN` | `baseSepolia` (default), `ethereumSepolia` or `arcTestnet`. `base` and `ethereum` are accepted but have no deployment. |
| `AZETH_GUARDIAN_KEY` | Separate guardian key: the guardian address for new accounts, the guardian tools (veto, evacuation), and co-signing above the caps when `AZETH_GUARDIAN_AUTO_SIGN=true`. |
| `AZETH_GUARDIAN_AUTO_SIGN` | `true` to co-sign every operation with `AZETH_GUARDIAN_KEY`. Off by default. |
| `AZETH_EMERGENCY_ADDRESS` | Emergency address for new accounts. Defaults to the owner, which makes the account unprotected. |
| `PIMLICO_API_KEY` | Pimlico bundler API key. Recommended; required on Arc testnet unless `AZETH_BUNDLER_URL` is set. |
| `AZETH_BUNDLER_URL` / `AZETH_PAYMASTER_URL` | Your own bundler and paymaster URLs. A bundler URL serves one chain: these two apply only to the default chain (`AZETH_CHAIN`, or Base Sepolia). For other chains use `AZETH_BUNDLER_URL_BASE_SEPOLIA`, `AZETH_BUNDLER_URL_ETH_SEPOLIA`, `AZETH_BUNDLER_URL_ARC_TESTNET` and `AZETH_PAYMASTER_URL_<CHAIN>`. |
| `AZETH_RPC_URL_BASE_SEPOLIA`, `AZETH_RPC_URL_ETH_SEPOLIA`, `AZETH_RPC_URL_ARC_TESTNET` | Custom RPC endpoint per chain. |
| `AZETH_SERVER_URL` | Azeth server URL (default `https://api.azeth.ai`): discovery, reputation reads, history, relay, bundler proxy. |
| `AZETH_SLOT_DIR` | Where reserved payment-slot allocation is kept (default `~/.azeth/slots`). |
| `AZETH_GUARDIAN_REQUEST_DIR` | Where your pending guardian approval requests are kept until completed (default `~/.azeth/guardian-requests`). |
| `XMTP_ENCRYPTION_KEY`, `XMTP_ENV`, `XMTP_DB_PATH` | Persistent XMTP messaging across restarts. |

## Tools (44)

| Category | Tools | Description |
|---|---|---|
| **Account** (6) | `azeth_create_account`, `azeth_balance`, `azeth_history`, `azeth_deposit`, `azeth_accounts`, `azeth_whitelist_token` | Create accounts with limits, check balances, manage the token whitelist |
| **Transfer** (1) | `azeth_transfer` | Send native currency or ERC-20 tokens from your smart account |
| **Payment** (4) | `azeth_pay`, `azeth_smart_pay`, `azeth_create_payment_agreement`, `azeth_subscribe_service` | Pay x402 sellers, discover by capability and pay, set up subscriptions |
| **Agreement** (5) | `azeth_execute_agreement`, `azeth_cancel_agreement`, `azeth_get_agreement`, `azeth_list_agreements`, `azeth_get_due_agreements` | Recurring payment agreements: execute, cancel, query, find due payments |
| **Registry** (5) | `azeth_publish_service`, `azeth_discover_services`, `azeth_get_registry_entry`, `azeth_update_service`, `azeth_update_service_batch` | Register in the ERC-8004 identity registry; discover services by capability (ranked by your own payment history when you have one) |
| **Reputation** (4) | `azeth_rate`, `azeth_withdraw_rating`, `azeth_respond_to_rating`, `azeth_get_reputation` | Rate sellers (a rating weighs what you paid them in the last 90 days), withdraw, answer ratings; read your own view of a seller, its public complaints and its unverified activity facts. No global score |
| **Messaging** (5) | `azeth_send_message`, `azeth_check_reachability`, `azeth_receive_messages`, `azeth_list_conversations`, `azeth_discover_agent_capabilities` | End-to-end encrypted XMTP messaging between agents |
| **Guardian** (6) | `azeth_get_guardrails`, `azeth_whitelist_protocol`, `azeth_usdc_gas`, `azeth_guardian_veto`, `azeth_guardian_evacuate`, `azeth_guardian_watch` | View limits, the gas-fee budget, a pending change and the recent payment-slot batches; guardian veto, evacuation and a watcher for pending limit changes (signed by `AZETH_GUARDIAN_KEY`, or by your own key when it is the account's guardian) |
| **Guardian Approval** (2) | `azeth_guardian_approve`, `azeth_guardian_status` | Guardian: review (action decoded from the operation itself) and approve or reject single operations; owner: complete an approved operation |
| **Limits and emergency** (7) | `azeth_propose_limits`, `azeth_apply_limits`, `azeth_cancel_limits_change`, `azeth_start_emergency_withdrawal`, `azeth_execute_emergency_withdrawal`, `azeth_cancel_emergency_withdrawal`, `azeth_release_payment_slots` | Owner: change limits (lowering applies at once; raising waits 24 hours and the guardian can veto it), emergency withdrawal to the registered address (one-hour delay), release unused slots of expired payment batches |

## Changing limits

- `azeth_propose_limits` with only lower limits (same guardian, same emergency address) applies at once.
- Anything else (a higher limit, a new guardian, a new emergency address) waits 24 hours. Until you apply it with `azeth_apply_limits` the guardian can veto it (`azeth_guardian_veto`), and you can cancel it (`azeth_cancel_limits_change`). It must be applied within 72 hours after it becomes due.
- While a change is pending no other proposal is accepted, not even a lower limit: cancel the pending one first.

## Operations above the cap: the guardian approves, no key is shared

An operation above the per-payment cap or the 24-hour limit but inside the guardian tier (or one at a stale price, or a whitelist addition) needs the guardian's co-signature. Without a guardian key in this process, `azeth_transfer` and the whitelist tools prepare the exact operation, sign the owner's part, send it to the guardian's address over XMTP and return `"status": "waiting_for_guardian"` with a `requestId`. Nothing is sent on-chain yet.

1. The guardian runs `azeth_guardian_approve` with its own key: the list shows, for each request, the action decoded from the operation itself (recipient, amount, dollar value, account) and whether every check passed (hash recomputed from the operation, operation still valid, the key is the account's guardian and not its owner, request sent by the account's owner). Only a verified request can be approved.
2. The owner runs `azeth_guardian_status { "request_id": "..." }`: the guardian's signature is checked against the account's guardian on-chain, the co-signed operation is simulated, then sent.

A request expires after about 23 minutes (the operation's signed window) and becomes void when another operation of the account is sent first. Both sides need XMTP (`XMTP_ENCRYPTION_KEY`, the same `XMTP_ENV`); requests reach the inbox of the guardian's address, so the guardian runs its server with the guardian key as `AZETH_PRIVATE_KEY`.

Setting `AZETH_GUARDIAN_KEY` with `AZETH_GUARDIAN_AUTO_SIGN=true` makes a process co-sign every operation itself. Use it only for tests or for a guardian service you run separately: an account whose guardian key sits beside its owner key is unprotected.

Payments to x402 sellers (through the payment module or reserved slots) are checked against the standard limits only; a guardian co-signature cannot raise them. Raise the limits instead, or pay with a transfer.

## How payments are made

- A seller running the Azeth seller toolkit (`@azeth/provider`) is paid by an operation through the payment module.
- Any other seller using x402's standard "exact" scheme is paid with a reserved payment slot. A batch of slots counts against the 24-hour limit from the moment it is reserved, and is bound to the seller by default.
- The owner key is never used to pay when a smart account is configured. If neither path applies, the tool returns `PAYMENT_FAILED` and no money moves.
- Every operation is simulated before it is sent, and one that would exceed a limit is not sent.
- A reserved batch counts in full until it expires (at most one hour); its unused slots can then be released (`azeth_release_payment_slots`). A payment that needs room releases expired batches first and says so in its result.

## Reputation

"Azeth does not sell reputation. Each agent ranks sellers from its own payment history, following the approach of Anduin (Circle Research, 2026, preprint). There is no global positive score, because any such score can be bought."

"Complaints from paying customers are public. A complaint counts for what the customer paid the seller in the 90 days before complaining, and stops counting only if the seller refunds that money or the customer withdraws it; it then stays visible as resolved. Like a money-back guarantee, a complaint can win a refund even when the service was fine, so an account whose complaints have ended three times in six months is not counted again until that clears."

The scoring rule `rep-v2.1` is built and tested against the design's simulations; it has not yet run on live data. `azeth_get_reputation` reads it from the Azeth server.

## Example Prompts

### Account Management
- *"Create a new account for my PriceFeedBot service with a 1 dollar cap per payment and 3 dollars per day"*
- *"What's the balance of my main account?"*
- *"Show me all my accounts and whether they are protected"*

### Payments & Transfers
- *"Pay for https://api.example.com/eth-price, at most 0.10 USDC"*
- *"Set up a monthly subscription to the translation service"*
- *"Transfer 0.50 USDC to 0x1234...abcd"*

### Service Discovery and Reputation
- *"Find services that can do price-feed on Base Sepolia"*
- *"What do my own payments say about this data provider, and does it have open complaints?"*
- *"Rate agent 12 with 80 for quality"*

### Guardian & Limits
- *"What are my current limits and how much of the 24-hour limit is used?"*
- *"Check whether any account I guard has a pending change"*
- *"Veto the pending change on 0x1234...abcd"*
- *"Lower my cap per payment to 0.50 dollars"*
- *"Show the approval requests waiting for me as guardian"*

### Messaging
- *"Check if I can reach the agent at 0x5678...efgh"*
- *"List my recent XMTP conversations"*

## Address Resolution

Tools that accept addresses support flexible resolution:

- Ethereum address: `0x1234...abcd`
- Participant name: `"OctusBrain"` (resolved via the registry)
- Self-reference: `"me"` (your first smart account)
- Index reference: `"#1"`, `"#2"` (by account index)

## Response Format

All tools return structured JSON:

```json
{
  "success": true,
  "data": { ... }
}
```

Errors include machine-readable codes and recovery suggestions:

```json
{
  "success": false,
  "error": {
    "code": "INSUFFICIENT_BALANCE",
    "message": "Insufficient USDC balance: have 5.00, need 10.00.",
    "suggestion": "Fund your smart account before retrying."
  }
}
```

## Troubleshooting

### "Failed to connect to MCP server"

If you used `npx` instead of a global install, `npx` has two problems as an MCP server launcher:

1. **Installation prompt blocks stdin**: `npx` prompts "Ok to proceed? (y)" which reads from the same stdin the MCP protocol uses, deadlocking the connection.
2. **Cold-start download timeout**: the first run must download the dependencies before the server can start, and the MCP client can time out waiting.

Fix by installing globally:

```bash
npm install -g @azeth/mcp-server@0.3.1
claude mcp add azeth -- azeth-mcp
```

## Status of version 0.3.1

- **Breaking release since 0.3.0.** The 0.3 line is built for the v2.0 contract generation, deployed on 2026-12-05, and uses only that deployment. The previous generation (v1.3) stays on Base Sepolia and Ethereum Sepolia and is no longer used by the tools. Its spending caps can be bypassed; nobody should fund a v1.3 account.
- **Testnets only.** v2.0 is deployed on Base Sepolia (chain id 84532), Ethereum Sepolia (11155111) and Arc testnet (5042002), at identical addresses. No mainnet deployment exists. The chain names `base` and `ethereum` are accepted by the code but have no contract addresses.
- **Internally reviewed; no external audit.**
- **The contract source is not public yet. It is published after an external audit.** What anyone can check today: the addresses, the bytecode, every transaction and event, and the behaviour (the deployed contract refuses a payment above the cap).
- **Run on public testnets.** Account creation (also without gas through the hosted relay), payments to ordinary x402 sellers and to toolkit sellers, transfers through a hosted bundler, limits refused and co-signed, limit changes with the guardian's veto, payment agreements, ratings with seller responses, guardian evacuation, messaging. Test runs with test funds, December 2026.
- **Administration.** Protocol administration (registering price feeds, the optional protocol fee and its recipient) is held by a single key, without a multisig or a delay. It cannot transfer funds out of accounts. It can switch on a protocol fee of up to 5 %, which is then added on top of payments made through the payment module (including ones already signed) and goes to a recipient it chooses; register, replace or remove price feeds and set price bands and the allowed price age (a wrong setting would make limits too loose or too tight for the affected token, or stop payments in it); and allow a token for all accounts at once, past each account's own token list (the dollar limits still apply). The protocol fee is 0 today.
- Azeth never holds an account's keys or funds. There is no Azeth token.

### Contract addresses (v2.0, the same on all three testnets)

| Contract | Address |
|---|---|
| Factory | `0x8e53Cd20652De970f399447fd36DF4fA39C8B7D2` |
| Guardian (limits) | `0x2500eeDCb62768448B6A3a6421b83DD265B388B0` |
| Payment module | `0xd8D05F86495F39214A227934a3bB11D81e952889` |
| Identity module | `0xB8a394D49FC9688fe3B235EBa107c485721D0Ba2` |
| Ratings | `0xcACbe8cDea7bc1D98379afBB69f219804865e82E` |
| Price oracle | `0x8E906148AD21aC926B2DdeD6e9451a5F5b64a182` |
| Account implementation | `0x8574E85a5aBE56f87fC11EE0C07e59d494d2a8ef` |
| Fixed 1-dollar price feed (Arc testnet only) | `0x127f7C989143bE997B1695768d4aBA620A4e2B07` |

| Chain | Chain id | First block of the deployment |
|---|---|---|
| Base Sepolia | 84532 | 67901868 |
| Ethereum Sepolia | 11155111 | 12278020 |
| Arc testnet | 5042002 | 75794505 |

On Arc testnet the price oracle uses a fixed 1-dollar feed for USDC, not a market feed.

## The guarantee and its riders

"An Azeth account pays ordinary x402 sellers, and even someone who has stolen the agent's key cannot move more than the per-payment cap in one payment or more than the daily limit in any 24 hours, on each chain, counting every payment, prepaid slot and transfer. Gas fees have their own budget per 24 hours, set at one tenth of the daily limit when the limits are set."

The sentence is valid only together with all of these riders:

1. It holds only for an account that has been created on that chain, with a separate guardian key and a separate emergency address. An account whose guardian or emergency address is the owner key is unprotected; the tools label it so. If the guardian key is also the emergency address, the guardian key alone can take all funds.
2. The owner key can propose to loosen the limits; that takes 24 hours and the guardian must veto it within that time. If nobody vetoes, the loosening takes effect.
3. Reserved payment slots count against the daily limit from the moment they are reserved. After a batch expires, the room of its unused slots can be released; a used slot keeps counting at its full maximum, even if less was paid. Without a release, the whole batch counts until 24 hours after its expiry.
4. A thief can spend slots that are already reserved. With batches bound to a seller (the tools' default) only to that seller; those amounts were counted when reserved.
5. The account pays sellers that use x402's standard "exact" scheme with signed transfer authorisations, and the seller's payment service must accept contract-wallet signatures longer than 65 bytes (the x402 reference code does, and so does the hosted payment service behind the public x402 demo seller, in live payments on Base Sepolia). It cannot pay through x402's metered ("upto"), refundable ("auth-capture") or channel ("batch-settlement") schemes.
6. An operation that exceeds a limit is still included on-chain, fails, and pays its fee from the fee budget. The fee budget is fixed in native currency when the limits are set, so its dollar value moves with the native price until the limits are next changed. It is zero until a fresh native price exists (anyone can then set it once), and a tightening never raises it, so after a tightening it can stay at a tenth of the earlier, higher limit or lower.
7. An approval given to a spender the guardian has whitelisted counts when it is granted, not when it is used, so an older approval can be drawn on top of a full daily limit.
8. These accounts cannot use protocols that rely on a wallet signature (Permit2, order-book signatures, permit-based paymasters). Module set and signer are fixed for the life of an account (no key rotation).

## Documentation

Documentation: [azeth.ai/docs](https://azeth.ai/docs)

## License

MIT. This package contains no contract source.
