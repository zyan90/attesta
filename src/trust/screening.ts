// Wallet sanctions screening and IP geo-blocking (no KYB). Fails closed: if the screening
// source errors, new funding is refused. The MVP ships a denylist source; plug OpenSanctions
// yente or a commercial API in behind the same interface once DECISIONS O-04 is made.
export interface SanctionsSource {
  isSanctioned(wallet: string): Promise<boolean>;
}

export class DenylistSource implements SanctionsSource {
  set: Set<string>;
  constructor(list: string[]) {
    this.set = new Set(list.map((a) => a.toLowerCase()));
  }
  async isSanctioned(wallet: string) {
    return this.set.has(wallet.toLowerCase());
  }
}

export async function screenWallet(src: SanctionsSource, wallet: string, failClosed = true): Promise<boolean> {
  try {
    return await src.isSanctioned(wallet);
  } catch {
    return failClosed; // treat as sanctioned when the screener is down
  }
}

/** Country from common edge headers (Cloudflare / Vercel / generic proxy). */
export function requestCountry(headers: Record<string, string | string[] | undefined>): string | null {
  const v = headers['cf-ipcountry'] ?? headers['x-vercel-ip-country'] ?? headers['x-country-code'];
  const s = Array.isArray(v) ? v[0] : v;
  return s ? s.toUpperCase() : null;
}
