import { CreditTypeEnum } from '../bonds/interfaces/bond.interface';
import { HttpPriceSource, MAX_QUOTE_BYTES } from './http-price.source';

const feed = { id: 'feed-a', url: 'https://feed.example/price', creditTypes: [CreditTypeEnum.Carbon] };
const publicDns = async () => ['93.184.216.34'];

describe('HttpPriceSource (#204)', () => {
  const fetchMock = jest.fn();
  const realFetch = global.fetch;
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  const respond = (status: number, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
    fetchMock.mockResolvedValue({
      ok: status < 400,
      status,
      headers: new Headers(headers),
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    });

  it('requests the credit type and parses a conforming quote', async () => {
    respond(200, { price: '12.50', currency: 'usd', observedAt: '2026-09-25T10:00:00Z' });
    const source = new HttpPriceSource(feed, publicDns);

    const quote = await source.fetchQuote(CreditTypeEnum.Carbon, new AbortController().signal);

    expect(String(fetchMock.mock.calls[0][0])).toBe('https://feed.example/price?creditType=Carbon');
    expect(quote).toEqual({ price: 12.5, currency: 'USD', observedAt: new Date('2026-09-25T10:00:00Z') });
  });

  it('only supports its configured credit types', () => {
    const source = new HttpPriceSource(feed, publicDns);
    expect(source.supports(CreditTypeEnum.Carbon)).toBe(true);
    expect(source.supports(CreditTypeEnum.Biodiversity)).toBe(false);
  });

  it('rejects an HTTP error and a malformed body instead of returning a price', async () => {
    const source = new HttpPriceSource(feed, publicDns);
    const signal = new AbortController().signal;

    respond(503, {});
    await expect(source.fetchQuote(CreditTypeEnum.Carbon, signal)).rejects.toThrow('HTTP 503');

    respond(200, { price: 'twelve', currency: 'USD', observedAt: 'yesterday' });
    await expect(source.fetchQuote(CreditTypeEnum.Carbon, signal)).rejects.toThrow();
  });

  describe('destination and content allow-lists (#666)', () => {
    const signal = new AbortController().signal;
    const quote = { price: 10, currency: 'USD', observedAt: '2026-09-25T10:00:00Z' };

    it('refuses redirects so a feed cannot send the request to another host', async () => {
      respond(200, quote);
      await new HttpPriceSource(feed, publicDns).fetchQuote(CreditTypeEnum.Carbon, signal);
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
    });

    it.each([
      ['plain http', { url: 'http://feed.example/price' }, /must use https/],
      ['embedded credentials', { url: 'https://user:pass@feed.example/price' }, /credentials/],
      ['a loopback literal', { url: 'https://127.0.0.1/price' }, /non-public/],
      ['the cloud metadata address', { url: 'https://169.254.169.254/latest' }, /non-public/],
      ['a private IPv6 literal', { url: 'https://[fd00::1]/price' }, /non-public/],
    ])('blocks %s before any request is made', async (_label, override, error) => {
      const source = new HttpPriceSource({ ...feed, ...override }, publicDns);
      await expect(source.fetchQuote(CreditTypeEnum.Carbon, signal)).rejects.toThrow(error);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('blocks a hostname when any resolved address is private (DNS rebinding)', async () => {
      const source = new HttpPriceSource(feed, async () => ['93.184.216.34', '10.0.0.5']);
      await expect(source.fetchQuote(CreditTypeEnum.Carbon, signal)).rejects.toThrow(/non-public/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reports a DNS failure as a source error, never a price', async () => {
      const source = new HttpPriceSource(feed, async () => {
        throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });
      });
      await expect(source.fetchQuote(CreditTypeEnum.Carbon, signal)).rejects.toThrow('EAI_AGAIN');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('lets a local development feed opt in to private addresses', async () => {
      respond(200, quote);
      const source = new HttpPriceSource({ ...feed, url: 'https://localhost:8443/price', allowPrivateNetwork: true }, async () => ['127.0.0.1']);
      await expect(source.fetchQuote(CreditTypeEnum.Carbon, signal)).resolves.toMatchObject({ price: 10 });
    });

    it('accepts application/json with a charset parameter', async () => {
      respond(200, quote, { 'content-type': 'application/json; charset=utf-8' });
      await expect(new HttpPriceSource(feed, publicDns).fetchQuote(CreditTypeEnum.Carbon, signal)).resolves.toMatchObject({ price: 10 });
    });

    it.each([
      ['HTML', { 'content-type': 'text/html' }],
      ['a missing content type', {}],
    ])('rejects %s', async (_label, headers) => {
      respond(200, quote, headers);
      await expect(new HttpPriceSource(feed, publicDns).fetchQuote(CreditTypeEnum.Carbon, signal)).rejects.toThrow(/content type/);
    });

    it('rejects an oversized body, declared or actual', async () => {
      const source = new HttpPriceSource(feed, publicDns);
      respond(200, quote, { 'content-type': 'application/json', 'content-length': String(MAX_QUOTE_BYTES + 1) });
      await expect(source.fetchQuote(CreditTypeEnum.Carbon, signal)).rejects.toThrow(/exceeds/);

      respond(200, JSON.stringify({ ...quote, pad: 'x'.repeat(MAX_QUOTE_BYTES) }));
      await expect(source.fetchQuote(CreditTypeEnum.Carbon, signal)).rejects.toThrow(/exceeds/);
    });
  });
});
