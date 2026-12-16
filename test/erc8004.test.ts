// scripts/erc8004-register.ts refuses an agent card that does not name Attesta's MCP server, x402 discovery URL
// and site, and refuses to send without a key; it never prints the key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardProblems, DEFAULT_URI } from '../scripts/erc8004-register.ts';

const good = {
  type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
  name: 'Attesta',
  description: 'Verified GPU compute on Robinhood Chain, judged by the onchain AttestaRegistry.',
  services: [
    { name: 'web', endpoint: 'https://www.attestagpu.xyz' },
    { name: 'MCP', endpoint: 'https://api.attestagpu.xyz/mcp' },
    { name: 'x402', endpoint: 'https://api.attestagpu.xyz/x402/discovery/resources' },
  ],
  x402Support: false,
  active: true,
};

test('erc8004: the agent card must name the MCP server, the x402 endpoint and the site', () => {
  assert.deepEqual(cardProblems(good, DEFAULT_URI), []);
  assert.match(cardProblems({ ...good, services: good.services.slice(0, 2) }, DEFAULT_URI).join(), /x402/);
  assert.match(cardProblems({ ...good, services: [] }, DEFAULT_URI).join(), /MCP/);
  assert.match(cardProblems({ ...good, active: false }, DEFAULT_URI).join(), /active/);
  assert.match(cardProblems(good, 'http://insecure.example/card.json').join(), /https/);
  assert.deepEqual(cardProblems(null, DEFAULT_URI), ['the agent card is not a JSON object']);
});
