import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchFromXCPIO, fetchTradingPair, getXCPPrice, getXcpPriceHistory, getXcpStats } from "./price";

describe("canonical XCP price", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the reviewed v2 ticker contract", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({
          result: { xcp: { usd: 1.25, change_pct: 2.5 }, btc: null, as_of: 1 },
        }),
      );
    vi.stubGlobal("fetch", fetch);

    await expect(fetchFromXCPIO()).resolves.toEqual({ xcp: { usd: 1.25 } });
    expect(fetch).toHaveBeenCalledWith(
      "https://api.xcp.io/v2/price/ticker",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("rejects missing and non-positive quotes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ result: { xcp: { usd: 0 } } })),
    );
    await expect(fetchFromXCPIO()).rejects.toThrow("Invalid XCP price value");
  });

  it("reads the live dispenser ask from the ticker", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          result: {
            xcp: {
              usd: 4.56,
              change_pct: null,
              sats: 5700,
              quote: "confirmed_unit_dispenser_ask",
            },
          },
        }),
      ),
    );

    await expect(getXcpStats()).resolves.toEqual({
      price: 4.56,
      change24h: null,
      satsPerXcp: 5700,
    });
  });
});

describe("XCP price source", () => {
  // Quotes are shared for a minute. Each case runs on a clock past the previous case's quote.
  let minutesLater = 0;
  beforeEach(() => {
    minutesLater += 2;
    const now = Date.now() + minutesLater * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** xcp.io is the only source: a request to any other host fails the test. */
  const stub = (ticker: () => Response) =>
    vi.fn(async (url: string) => {
      if (new URL(url).host !== "api.xcp.io") throw new Error(`unexpected fetch: ${url}`);
      return ticker();
    });
  const quote = (usd: number) => () => Response.json({ result: { xcp: { usd } } });
  const unavailable = () => new Response("", { status: 503 });

  it("reads the canonical ticker", async () => {
    const fetch = stub(quote(2.87));
    vi.stubGlobal("fetch", fetch);

    await expect(getXCPPrice()).resolves.toBe(2.87);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.xcp.io/v2/price/ticker",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("returns null and asks nobody else when the ticker fails", async () => {
    const fetch = stub(unavailable);
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(getXCPPrice()).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns null rather than a zero when the quote is unusable", async () => {
    vi.stubGlobal("fetch", stub(quote(0)));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(getXCPPrice()).resolves.toBeNull();
  });

  it("shares one request among concurrent callers and reuses the quote for a minute", async () => {
    const fetch = stub(quote(2.87));
    vi.stubGlobal("fetch", fetch);

    const [first, second] = await Promise.all([getXCPPrice(), getXCPPrice()]);
    expect([first, second]).toEqual([2.87, 2.87]);
    await expect(getXCPPrice()).resolves.toBe(2.87);
    expect(fetch).toHaveBeenCalledTimes(1);

    const later = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await expect(getXCPPrice()).resolves.toBe(2.87);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not remember a failure", async () => {
    vi.stubGlobal("fetch", stub(unavailable));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(getXCPPrice()).resolves.toBeNull();

    vi.stubGlobal("fetch", stub(quote(3)));
    await expect(getXCPPrice()).resolves.toBe(3);
  });

  it("gives up on a stalled ticker after five seconds", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const fetch = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      }));
      vi.stubGlobal("fetch", fetch);

      const pending = getXCPPrice();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds stalled price history and trading pair fetches with a timeout", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      })));

      const historyPromise = getXcpPriceHistory().catch((error: unknown) => error);
      const pairPromise = fetchTradingPair("XCP", "BTC").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await historyPromise).toBeInstanceOf(Error);
      expect(await pairPromise).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
  });
});
