import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { z } from 'zod';
import { CreditTypeEnum } from '../bonds/interfaces/bond.interface';
import { isPublicIpAddress } from '../common/validation/url-content-allowlist';
import { FeedConfig } from './valuation.config';
import { CreditPriceSource, PriceQuote } from './valuation.interface';

/**
 * A configured HTTP price feed (#204).
 *
 * Contract: `GET <url>?creditType=<CreditType>` answers with
 * `{ "price": number | numeric string, "currency": "USD", "observedAt": ISO-8601 }`,
 * the price of one whole credit. Operators point CREDIT_PRICE_FEEDS at feeds
 * (or thin adapters in front of vendors) that honour this contract; any
 * response that does not is reported as a source error, never as a price.
 *
 * Destination and content allow-lists (#666): the feed must be https without
 * credentials, every address its host resolves to must be public (unless the
 * feed sets `allowPrivateNetwork` for local development), redirects are
 * refused so a feed cannot bounce the request to another host, and only a
 * small `application/json` body is read.
 */
const quoteSchema = z.object({
  price: z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/).transform(Number)]),
  currency: z.string().length(3).transform((c) => c.toUpperCase()),
  observedAt: z.string().datetime({ offset: true }).transform((s) => new Date(s)),
});

/** A quote is a few hundred bytes; anything far larger is not a quote. */
export const MAX_QUOTE_BYTES = 16 * 1024;

export type FeedResolver = (hostname: string) => Promise<string[]>;

const resolveAll: FeedResolver = async (hostname) =>
  (await dns.lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export class HttpPriceSource implements CreditPriceSource {
  readonly id: string;
  private readonly types: ReadonlySet<CreditTypeEnum>;

  constructor(
    private readonly feed: FeedConfig,
    private readonly resolve: FeedResolver = resolveAll,
  ) {
    this.id = feed.id;
    this.types = new Set(feed.creditTypes);
  }

  supports(creditType: CreditTypeEnum): boolean {
    return this.types.has(creditType);
  }

  async fetchQuote(creditType: CreditTypeEnum, signal: AbortSignal): Promise<PriceQuote> {
    const url = new URL(this.feed.url);
    url.searchParams.set('creditType', creditType);
    await this.assertDestinationAllowed(url);

    const response = await fetch(url, { signal, redirect: 'error', headers: { accept: 'application/json' } });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return quoteSchema.parse(JSON.parse(await readAllowedBody(response)));
  }

  private async assertDestinationAllowed(url: URL): Promise<void> {
    if (url.protocol !== 'https:') {
      throw new Error(`Feed ${this.id} must use https`);
    }
    if (url.username || url.password) {
      throw new Error(`Feed ${this.id} must not embed credentials in its URL`);
    }
    if (this.feed.allowPrivateNetwork) return;

    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = net.isIP(host) ? [host] : await this.resolve(host);
    if (addresses.length === 0 || !addresses.every(isPublicIpAddress)) {
      throw new Error(`Feed ${this.id} resolves to a non-public address`);
    }
  }
}

async function readAllowedBody(response: Response): Promise<string> {
  const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (mime !== 'application/json') {
    throw new Error(`Unexpected content type "${mime || 'none'}"; expected application/json`);
  }
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_QUOTE_BYTES) {
    throw new Error(`Quote body of ${declared} bytes exceeds ${MAX_QUOTE_BYTES}`);
  }
  const body = await response.text();
  if (Buffer.byteLength(body) > MAX_QUOTE_BYTES) {
    throw new Error(`Quote body exceeds ${MAX_QUOTE_BYTES} bytes`);
  }
  return body;
}
