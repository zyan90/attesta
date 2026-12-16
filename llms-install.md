# Installing the Attesta MCP server

Attesta is a **remote** MCP server. There is nothing to clone, build or run locally: add the URL to your MCP client.

- URL: `https://api.attestagpu.xyz/mcp`
- Transport: Streamable HTTP (stateless, POST only)
- Server name: `attesta`

## Cline

Add this to `cline_mcp_settings.json` (MCP Servers > Configure):

```json
{
  "mcpServers": {
    "attesta": {
      "type": "streamableHttp",
      "url": "https://api.attestagpu.xyz/mcp",
      "disabled": false
    }
  }
}
```

That is enough for the verification and catalogue tools: `get_verdict`, `list_verdicts`, `get_verifier_config`, `list_skus`, `search_offers`, `create_quote`, `get_receipt`. They need no key.

## Renting (optional)

Renting, extending and closing jobs need an API key tied to a wallet. Ask the user to sign in once:

1. `POST https://api.attestagpu.xyz/v1/auth/challenge` with `{"wallet": "0x…"}`.
2. The user signs the returned `message` with that wallet (never ask for the private key).
3. `POST https://api.attestagpu.xyz/v1/auth/login` with `{"nonce": "…", "signature": "0x…"}` returns `api_key` (`atk_…`).

Then add the header:

```json
"headers": { "Authorization": "Bearer atk_..." }
```

Every spend needs `preview_spend` first and `confirm: true`; payment transactions come back unsigned for the user's wallet. No tool can move funds.

## Check it works

Call `get_verifier_config`: it returns the AttestaRegistry address on Robinhood Chain (`0xB2c9002fC057d5A7499b7402dB18DB44440b73C0`) and the verifier's seats and fees.

More: https://www.attestagpu.xyz/skill.md
