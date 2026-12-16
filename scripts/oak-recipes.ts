// Generates the oak-recipe/v1 recipes in integrations/oak-recipe/recipes from the deployed AttestaRegistry ABI (@attesta/contracts).
// Every recipe is a read: no transaction, no approval, no value.  node scripts/oak-recipes.ts
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import { addressesFor, attestaRegistryAbi } from '@attesta/contracts';

const dir = fileURLToPath(new URL('../integrations/oak-recipe/recipes/', import.meta.url));
const REGISTRY = getAddress(addressesFor(4663).registry);
const JOB_KEY = 'Verifier job key (bytes32), from get_verdict on the Attesta MCP or the JobRegistered event';

/** [recipe name, registry function, description, input descriptions] */
export const RECIPES: [string, string, string, Record<string, string>][] = [
  ['verdict', 'verdictOf', "A rental's finalized verdict on AttestaRegistry. state: 0 Match, 1 Insufficient Evidence, 2 Mismatch; field: the deciding field; results: 2 bits per field (0 match, 1 mismatch, 2 insufficient). Reverts with NotFinalized until the reveal window has passed and someone finalizes.", { jobKey: JOB_KEY }],
  ['job-status', 'jobMeta', 'A rental on AttestaRegistry: marketplace id, node index, buyer, registration block, close time and status (0 none, 1 open, 2 closed, 3 finalized).', { jobKey: JOB_KEY }],
  ['job-terms', 'jobTerms', 'The terms a rental was registered with: policy version, latest end, GPU product id, GPU count, listed price (micro-USD per hour), validated flag, nominal VRAM and the throughput floor.', { jobKey: JOB_KEY }],
  ['report-commits', 'commitsOf', "The provider's and buyer's usage-report commits for a rental (zero = not committed) and which have revealed (bit 0 provider, bit 1 buyer).", { jobKey: JOB_KEY }],
  ['job-key', 'jobKeyOf', 'The verifier job key for a marketplace id, the marketplace job id (bytes32) and a segment number.', { marketId: 'Marketplace id on AttestaRegistry', jobId: 'Marketplace job id as bytes32', segment: 'Segment number, 0 for the first' }],
  ['marketplace', 'marketInfo', 'A marketplace registered on AttestaRegistry: its key, depositor, open jobs, quiet-since time and whether it is active.', { marketId: 'Marketplace id (1, 2, ...)' }],
  ['node', 'nodeOf', 'A GPU node registered on AttestaRegistry: its record (agent, GPU set hash, model, count) and GPU product id.', { nodeIdx: 'Node index (0, 1, ...)' }],
  ['market-count', 'marketCount', 'How many marketplaces are registered on AttestaRegistry.', {}],
  ['node-count', 'nodeCount', 'How many GPU nodes are registered on AttestaRegistry.', {}],
  ['policy', 'policy', 'The verification policy in force: version, commit and reveal windows, and the tolerance for every compared field.', {}],
];

export function build() {
  return RECIPES.map(([name, fn, description, inputs]) => {
    const f = attestaRegistryAbi.find((x: any) => x.type === 'function' && x.name === fn) as any;
    if (!f || !['view', 'pure'].includes(f.stateMutability)) throw new Error(`${fn} is not a read on AttestaRegistry`);
    return {
      schema: 'oak-recipe/v1',
      project: 'attesta',
      name,
      description,
      chainId: 4663,
      contract: REGISTRY,
      function: { type: 'function', name: f.name, stateMutability: f.stateMutability, inputs: f.inputs, outputs: f.outputs },
      inputs: f.inputs.map((i: any) => ({ name: i.name, type: i.type, description: inputs[i.name] ?? i.name })),
      kind: 'read',
    };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) rmSync(dir + f);
  for (const r of build()) writeFileSync(`${dir}${r.name}.recipe.json`, JSON.stringify(r, null, 2) + '\n');
  console.log(`wrote ${RECIPES.length} recipes for ${REGISTRY}`);
}
