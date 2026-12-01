// Throwaway Turnkey API credentials for tests (generated per run; never real). Live-mode boots refuse
// an in-process key signer on mainnet, so test configs declare a Turnkey signer instead; building one
// touches no network.
import { generateKeyPairSync, ECDH } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwkPriv = privateKey.export({ format: 'jwk' }) as { d: string };
const jwkPub = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
const uncompressed = '04' + Buffer.from(jwkPub.x, 'base64url').toString('hex') + Buffer.from(jwkPub.y, 'base64url').toString('hex');

export const TURNKEY_TEST = {
  apiPublicKey: ECDH.convertKey(uncompressed, 'prime256v1', 'hex', 'hex', 'compressed') as string,
  apiPrivateKey: Buffer.from(jwkPriv.d, 'base64url').toString('hex').padStart(64, '0'),
};

/** Config fields for a test Turnkey signer. */
export const VAULT_CFG = { turnkeyApiPublicKey: TURNKEY_TEST.apiPublicKey, turnkeyApiPrivateKey: TURNKEY_TEST.apiPrivateKey, turnkeyApiBase: 'https://turnkey.invalid' };

/** A Turnkey signer setting for a wallet account address. */
export const turnkey = (address: string) => `turnkey:org-test:${address}`;
