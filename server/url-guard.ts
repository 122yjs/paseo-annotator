import { promises as dns, type LookupAddress, type LookupAllOptions } from "node:dns";
import { isIP } from "node:net";
import { isDisallowedPrototypeHostname } from "../shared/annotations";

type Lookup = (host: string, options: LookupAllOptions) => Promise<LookupAddress[]>;
let lookup: Lookup = dns.lookup;
const dnsChecks = new Map<string, Promise<void>>();

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function setUrlLookupForTests(replacement: Lookup = dns.lookup): void {
  lookup = replacement;
  dnsChecks.clear();
}

function isBlockedAddress(address: string): boolean {
  const ip = address.trim().replace(/^\[|\]$/g, "").split("%")[0];
  const family = isIP(ip);
  if (!family) return true;
  // Use the same canonical spelling as URL.hostname for expanded and mapped IPv6.
  const host = family === 6 ? new URL(`http://[${ip}]/`).hostname : ip;
  return isDisallowedPrototypeHostname(host);
}

async function checkDns(host: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let answers: LookupAddress[];
  try {
    answers = await Promise.race([
      lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS timeout")), 2_000);
      }),
    ]);
  } catch (cause) {
    throw new Error(`Blocked URL: DNS lookup failed for ${host}`, { cause });
  } finally {
    clearTimeout(timer);
  }
  if (!answers.length || answers.some(({ address }) => isBlockedAddress(address))) {
    throw new Error(`Blocked URL: unsafe DNS result for ${host}`);
  }
}

export async function assertAllowedUrl(raw: string, mainDocument = true): Promise<void> {
  const url = parseUrl(raw);
  if (!url) throw new Error("Blocked URL: invalid URL");
  if (!mainDocument && ["data:", "blob:", "about:"].includes(url.protocol)) return;
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Blocked URL scheme: ${url.protocol}`);
  }
  const host = url.hostname;
  if (isDisallowedPrototypeHostname(host)) {
    throw new Error(`Blocked URL host: ${host}`);
  }
  if (isIP(host.replace(/^\[|\]$/g, ""))) return;

  // Share the lookup across simultaneous subresources and redirect checks.
  const cached = dnsChecks.get(host);
  if (cached) return cached;
  const check = checkDns(host);
  dnsChecks.set(host, check);
  setTimeout(() => {
    if (dnsChecks.get(host) === check) dnsChecks.delete(host);
  }, 5_000).unref();
  return check;
}

export function assertAllowedRemoteAddress(address?: string): void {
  if (address && isBlockedAddress(address)) {
    throw new Error(`Blocked URL response from remote IP: ${address}`);
  }
}

export async function assertAllowedFinalUrl(href: unknown): Promise<void> {
  if (typeof href !== "string") throw new Error("Blocked URL: missing final URL");
  await assertAllowedUrl(href);
}
