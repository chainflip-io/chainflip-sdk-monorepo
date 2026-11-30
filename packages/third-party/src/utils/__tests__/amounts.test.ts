import { describe, it, expect } from 'vitest';
import { fromWholeUnits, toWholeUnits } from '../amounts.js';

describe(toWholeUnits, () => {
  it.each([
    [1_500_000_000_000_000_000n, 18, '1.5'],
    [100_000_000n, 8, '1'],
    [123_456_789n, 8, '1.23456789'],
    [1n, 18, '0.000000000000000001'],
    [10n, 6, '0.00001'],
    [0n, 18, '0'],
    [123n, 0, '123'],
    [12_345_678_901_234_567_890_123n, 6, '12345678901234567.890123'],
  ])('converts %s with %s decimals to "%s"', (amount, decimals, expected) => {
    expect(toWholeUnits(amount, decimals)).toBe(expected);
  });
});

describe(fromWholeUnits, () => {
  it.each([
    ['1.5', 18, 1_500_000_000_000_000_000n],
    ['0.0495', 8, 4_950_000n],
    ['3', 6, 3_000_000n],
    ['0', 18, 0n],
    ['007.10', 2, 710n],
    ['12', 0, 12n],
  ])('converts "%s" with %s decimals to %s', (amount, decimals, expected) => {
    expect(fromWholeUnits(amount, decimals)).toBe(expected);
  });

  it.each([
    ['0.123456789', 6, 123_456n],
    ['0.0000009', 6, 0n],
    ['12.9', 0, 12n],
  ])('truncates "%s" to %s decimals', (amount, decimals, expected) => {
    expect(fromWholeUnits(amount, decimals)).toBe(expected);
  });

  it.each(['', '-1', '1.', '.5', '1e5', '1,5', ' 1', '1.2.3', 'NaN'])('rejects "%s"', (amount) => {
    expect(() => fromWholeUnits(amount, 18)).toThrow(`invalid amount "${amount}"`);
  });
});

describe('round trip', () => {
  it.each([
    [0n, 18],
    [1n, 18],
    [1_500_000_000_000_000_000n, 18],
    [4_950_000n, 8],
    [999_999n, 6],
    [42n, 0],
  ])('fromWholeUnits(toWholeUnits(%s, %s)) returns the original amount', (amount, decimals) => {
    expect(fromWholeUnits(toWholeUnits(amount, decimals), decimals)).toBe(amount);
  });
});
