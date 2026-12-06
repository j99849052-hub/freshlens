import { type LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { get as getHttp } from 'node:http';
import { get as getHttps } from 'node:https';
import { BlockList, isIP } from 'node:net';

export type LookupPage = (hostname: string) => Promise<LookupAddress[]>;
export const lookupPage: LookupPage = hostname => lookup(hostname, { all: true });

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) nonPublic.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function isPublicAddress({ address, family }: LookupAddress): boolean {
  if (family === 4 && isIP(address) === 4) return !nonPublic.check(address, 'ipv4');
  return family === 6 && isIP(address) === 6 &&
    globalV6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6');
}

/** Resolve each hop once. The HTTP client must connect to an address from this validated answer. */
export async function resolvePageAddress(url: URL, resolve: LookupPage, signal: AbortSignal): Promise<LookupAddress> {
  const host = url.hostname.replace(/\.$/, '');
  // 带端口的公网站点（如 https://example.com:8443/a）允许抓取：内网防护由 DNS 公网校验承担。
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      !host.includes('.') || isIP(host) || /\.(?:localhost|local|internal|home\.arpa)$/i.test(host)) {
    throw new Error('Disallowed page destination');
  }
  const answers = await new Promise<LookupAddress[]>((accept, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    resolve(host).then(accept, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  if (answers.length === 0 || !answers.every(isPublicAddress)) throw new Error('Disallowed page address');
  return answers.find(answer => answer.family === 4) ?? answers[0]!;
}

const MAX_RESPONSE_BYTES = 768 * 1024;

export async function readPublicHtml(url: string): Promise<string | undefined> {
  const target = new URL(url);
  const signal = AbortSignal.timeout(4500);
  const address = await resolvePageAddress(target, lookupPage, signal);
  const response = await requestPage(target, address, {
    accept: 'text/html',
    'accept-encoding': 'identity',
  }, signal);
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('text/html')) {
    await response.body?.cancel();
    return undefined;
  }
  return response.text();
}

export function requestPage(
  url: URL, address: LookupAddress, headers: Record<string, string>, signal: AbortSignal,
): Promise<Response> {
  const get = url.protocol === 'https:' ? getHttps : getHttp;
  return new Promise((resolve, reject) => {
    const request = get(url, {
      signal, headers, agent: false, family: address.family,
      lookup: (_host, _options, done) => done(null, address.address, address.family),
    }, async response => {
      try {
        const status = response.statusCode ?? 502;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (typeof value === 'string') responseHeaders.set(key, value);
        }
        if (status !== 200) {
          response.destroy();
          resolve(new Response(null, { status, headers: responseHeaders }));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of response as AsyncIterable<Buffer>) {
          const prefix = chunk.subarray(0, MAX_RESPONSE_BYTES - bytes);
          chunks.push(prefix);
          bytes += prefix.length;
          if (bytes === MAX_RESPONSE_BYTES) {
            responseHeaders.delete('content-length');
            break;
          }
        }
        resolve(new Response(Buffer.concat(chunks, bytes), { status, headers: responseHeaders }));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}
