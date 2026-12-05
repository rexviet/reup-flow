/**
 * Filtering and scoring of `market.php` products, against a real response for
 * "máy xay ăn dặm" captured by scripts/spike-addlivetag-market.py.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { foldVietnamese, queryTokens, scoreSuggestions, type MarketResponse } from '../../src/products/suggestions';

const MARKET = JSON.parse(
  readFileSync(resolve(__dirname, '../fixtures/products/market-may-xay-an-dam.json'), 'utf8'),
) as MarketResponse;

const run = (opts: Partial<Parameters<typeof scoreSuggestions>[1]> = {}) =>
  scoreSuggestions(MARKET, { q: 'máy xay ăn dặm', priceMin: 100_000, limit: 100, ...opts });

describe('foldVietnamese / queryTokens', () => {
  it('drops tone marks and đ, and lower-cases', () => {
    expect(foldVietnamese('Máy Xay Ăn Dặm ĐA NĂNG')).toBe('may xay an dam da nang');
  });

  it('splits a keyword into words, ignoring punctuation', () => {
    expect(queryTokens('  máy-xay, ăn dặm ')).toEqual(['may', 'xay', 'an', 'dam']);
  });
});

describe('scoreSuggestions on the real "máy xay ăn dặm" market', () => {
  it('drops the cheap accessories: the 26.500đ gasket and the 28.900đ jar', () => {
    const names = run().suggestions.map((s) => s.name);
    expect(names.some((n) => n.startsWith('Dây ron cao su'))).toBe(false);
    expect(names.some((n) => n.startsWith('Phụ kiện máy xay SAMONO'))).toBe(false);
    // They are in the input, so the price floor is what removed them.
    const all = MARKET.products.map((p) => p.productName);
    expect(all.some((n) => n.startsWith('Dây ron cao su'))).toBe(true);
    expect(all.some((n) => n.startsWith('Phụ kiện máy xay SAMONO'))).toBe(true);
  });

  it('keeps only names that contain every word of the keyword', () => {
    // addlivetag already phrase-matches, so every real name passes; a relaxed match
    // (`matchMode` other than phrase) is what this guards against.
    const relaxed: MarketResponse = {
      ...MARKET,
      products: [
        { ...MARKET.products[1]!, productName: 'Máy xay sinh tố đa năng' },
        { ...MARKET.products[1]!, productName: 'Máy làm sữa hạt, xay ăn dặm' },
        { ...MARKET.products[1]!, productName: 'Máy xay ăn dặm có nắp' },
      ],
    };
    const names = scoreSuggestions(relaxed, { q: 'máy xay ăn dặm', priceMin: 0, limit: 10 }).suggestions.map(
      (s) => s.name,
    );
    expect(names.sort()).toEqual(['Máy làm sữa hạt, xay ăn dặm', 'Máy xay ăn dặm có nắp']);
    // "dặm" must be a whole word: "dam" inside another word does not count.
    const partial: MarketResponse = {
      ...MARKET,
      products: [{ ...MARKET.products[1]!, productName: 'Máy xay ăn damask' }],
    };
    expect(scoreSuggestions(partial, { q: 'máy xay ăn dặm', priceMin: 0, limit: 10 }).suggestions).toEqual([]);
    const { suggestions } = run();
    for (const s of suggestions) {
      const words = new Set(foldVietnamese(s.name).split(/[^a-z0-9]+/));
      for (const t of ['may', 'xay', 'an', 'dam']) expect(words.has(t)).toBe(true);
    }
  });

  it('does not credit growth when the product was tracked for under 7 days', () => {
    const young = run().suggestions.find((s) => s.item_id === '44051546837');
    expect(young).toBeDefined();
    expect(young!.days_tracked).toBe(2);
    expect(young!.growth).toBeNull();
    expect(young!.score_parts.growth_factor).toBeNull();
    // log1p(156) × (149000 × 0.025), with no growth factor at all.
    expect(young!.score).toBeCloseTo(Math.log1p(156) * 149_000 * 0.025, 6);
  });

  it('credits capped growth when the product was tracked long enough', () => {
    const bear = run().suggestions.find((s) => s.name.includes('BFM-045KN') && s.price === 2_190_000);
    expect(bear).toBeDefined();
    expect(bear!.days_tracked).toBe(9);
    expect(bear!.growth).toBeCloseTo(2.8571, 4);
    const commission = 2_190_000 * 0.085;
    expect(bear!.commission_per_order).toBeCloseTo(commission, 6);
    expect(bear!.score_parts.growth_factor).toBeCloseTo(1 + 0.2 * 2.8571, 6);
    expect(bear!.score).toBeCloseTo(Math.log1p(54) * commission * (1 + 0.2 * 2.8571), 4);
  });

  it('caps growth at 3', () => {
    const market: MarketResponse = {
      ...MARKET,
      products: [{ ...MARKET.products[1]!, growth: 50, daysTracked: 30 }],
    };
    const [s] = scoreSuggestions(market, { q: 'máy xay', priceMin: 0, limit: 10 }).suggestions;
    expect(s!.score_parts.growth_factor).toBeCloseTo(1.6, 6);
  });

  it('orders by score, best first, and honours the limit', () => {
    const { suggestions } = run();
    expect(suggestions.length).toBeGreaterThan(3);
    for (let i = 1; i < suggestions.length; i++) {
      expect(suggestions[i - 1]!.score).toBeGreaterThanOrEqual(suggestions[i]!.score);
    }
    expect(run({ limit: 2 }).suggestions).toHaveLength(2);
  });

  it('applies an upper price bound when one is given', () => {
    const { suggestions } = run({ priceMax: 500_000 });
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.every((s) => s.price <= 500_000)).toBe(true);
  });

  it('returns the market summary the page shows', () => {
    expect(run().market).toEqual({
      total_products: 947,
      total_shops: 360,
      hhi: 0.1246,
      blue_ocean_score: 42.7,
      coverage: 0.2281,
    });
  });

  it('treats a missing sold30d or commission rate as zero, never as NaN', () => {
    const market: MarketResponse = {
      ...MARKET,
      products: [{ ...MARKET.products[1]!, sold30d: null, commissionRate: null }],
    };
    const [s] = scoreSuggestions(market, { q: 'máy xay', priceMin: 0, limit: 10 }).suggestions;
    expect(s!.score).toBe(0);
    expect(s!.commission_per_order).toBe(0);
  });
});
