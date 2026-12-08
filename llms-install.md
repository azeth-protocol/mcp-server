# Installing Azeth MCP Server

Version 0.3.0 is a breaking release for the v2.0 contracts and runs on testnets only (Base Sepolia, Ethereum Sepolia, Arc testnet). It is internally reviewed; no external audit. The contract source is not public yet. The guarantee and its riders are printed in the package README.

## Prerequisites

- Node.js 20+

## Quick Install

```bash
npm install -g @azeth/mcp-server@0.3.1
```

Add to your MCP client configuration:

```json
{
  "mcpServers": {
    "azeth": {
      "command": "azeth-mcp",
      "env": {
        "AZETH_CHAIN": "baseSepolia"
      }
    }
  }
}
```

If `AZETH_PRIVATE_KEY` is not set, the server generates an owner key and saves it at `~/.azeth/key`.

## Configuration

All variables are optional.

| Variable | Description |
|---|---|
| `AZETH_PRIVATE_KEY` | Owner private key (0x-prefixed, 64 hex chars). Generated and saved to `~/.azeth/key` if not set |
| `AZETH_CHAIN` | `baseSepolia` (default), `ethereumSepolia` or `arcTestnet`. `base` and `ethereum` are accepted but have no deployment |
| `AZETH_GUARDIAN_KEY` | Separate guardian key: guardian address for new accounts, guardian tools, and co-signing above the caps when `AZETH_GUARDIAN_AUTO_SIGN=true` |
| `AZETH_GUARDIAN_AUTO_SIGN` | Set to `true` to co-sign every operation with the guardian key |
| `AZETH_EMERGENCY_ADDRESS` | Emergency address for new accounts (defaults to the owner, which makes the account unprotected) |
| `PIMLICO_API_KEY` | Pimlico bundler key. Required on Arc testnet unless `AZETH_BUNDLER_URL` is set |
| `AZETH_BUNDLER_URL` | Your own ERC-4337 bundler URL. Applies only to the default chain (`AZETH_CHAIN`, or Base Sepolia). Per chain: `AZETH_BUNDLER_URL_BASE_SEPOLIA`, `AZETH_BUNDLER_URL_ETH_SEPOLIA`, `AZETH_BUNDLER_URL_ARC_TESTNET` |
| `AZETH_RPC_URL_BASE_SEPOLIA` | Custom RPC (per chain: `AZETH_RPC_URL_ETH_SEPOLIA`, `AZETH_RPC_URL_ARC_TESTNET`) |
| `AZETH_SERVER_URL` | Azeth server URL (default `https://api.azeth.ai`) |
| `AZETH_SLOT_DIR` | Where reserved payment-slot allocation is kept (default `~/.azeth/slots`) |
| `XMTP_ENCRYPTION_KEY` | For persistent XMTP messaging |

## For Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`

## For Claude Code

```bash
claude mcp add azeth -- azeth-mcp
```

## For Cursor

Add to MCP server settings in Cursor preferences.

## Verify Installation

After adding, ask your AI assistant: "Check my Azeth balance". It should invoke `azeth_balance`.

## Testnets only

No mainnet deployment exists. Use test funds only. An account is protected only when its guardian and its emergency address are separate from the owner key and from each other; pass both when you create an account.
