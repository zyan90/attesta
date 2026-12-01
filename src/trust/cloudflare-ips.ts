// Cloudflare's published edge ranges, vendored so geo trust never depends on a runtime fetch.
// Source: https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6
// Snapshot taken 2026-12-01 (UTC). Refresh by re-reading both lists; preflight compares them live.
export const CLOUDFLARE_SNAPSHOT_UTC = '2026-12-01T00:00:00Z';

export const CLOUDFLARE_IPV4 = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
];

export const CLOUDFLARE_IPV6 = ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];

// ---- minimal CIDR matching (no dependencies)
function v4(ip: string): bigint | null {
  const p = ip.split('.');
  if (p.length !== 4) return null;
  let n = 0n;
  for (const s of p) {
    if (!/^\d{1,3}$/.test(s) || Number(s) > 255) return null;
    n = (n << 8n) | BigInt(Number(s));
  }
  return n;
}

function v6(ip: string): bigint | null {
  if (!/^[0-9a-fA-F:]+$/.test(ip)) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string) => (s ? s.split(':') : []);
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...tail];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

/** Parse an IP as { bits, value }; IPv4-mapped IPv6 (::ffff:1.2.3.4) is treated as IPv4. */
export function parseIp(raw: string): { bits: 32 | 128; value: bigint } | null {
  const ip = raw.trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const a4 = v4(mapped ? mapped[1]! : ip);
  if (a4 !== null) return { bits: 32, value: a4 };
  const a6 = v6(ip);
  return a6 === null ? null : { bits: 128, value: a6 };
}

export function inCidr(ip: string, cidr: string): boolean {
  const [base, lenS] = cidr.split('/');
  const a = parseIp(ip);
  const b = parseIp(base!);
  const len = Number(lenS);
  if (!a || !b || a.bits !== b.bits || !Number.isInteger(len) || len < 0 || len > a.bits) return false;
  const shift = BigInt(a.bits - len);
  return a.value >> shift === b.value >> shift;
}

export function isCloudflareIp(ip: string | undefined | null): boolean {
  if (!ip) return false;
  return [...CLOUDFLARE_IPV4, ...CLOUDFLARE_IPV6].some((c) => inCidr(ip, c));
}
