import { describe, it, expect } from 'vitest';
import { getAddressSpellings, toChecksumAddress } from '../addresses.js';

describe(toChecksumAddress, () => {
  // test vectors from eip-55
  it.each([
    '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
    '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
    '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
  ])('checksums %s', (address) => {
    expect(toChecksumAddress(address.toLowerCase())).toBe(address);
    expect(toChecksumAddress(address.toUpperCase().replace('0X', '0x'))).toBe(address);
  });
});

describe(getAddressSpellings, () => {
  it('returns a checksummed evm address and its lower case form', () => {
    expect(getAddressSpellings('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')).toEqual([
      '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
      '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed',
    ]);
  });

  it.each([
    'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
    '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
    'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8',
  ])('leaves %s as given', (address) => {
    expect(getAddressSpellings(address)).toEqual([address]);
  });
});
