import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

const EVM_ADDRESS = /^0x[0-9a-f]{40}$/i;

// eip-55: a hex letter is upper case where the same nibble of the lower case address's hash is >= 8
export const toChecksumAddress = (address: string) => {
  const hex = address.slice(2).toLowerCase();
  const hash = bytesToHex(keccak_256(utf8ToBytes(hex)));
  const checksummed = [...hex]
    .map((char, i) => (parseInt(hash[i], 16) >= 8 ? char.toUpperCase() : char))
    .join('');
  return `0x${checksummed}`;
};

// clients send evm addresses either checksummed or in lower case, and we store them as sent.
// matching each spelling exactly keeps the address indexes usable, which a case-insensitive
// comparison would not. other chains' addresses are case-sensitive and match only as given
export const getAddressSpellings = (address: string) =>
  EVM_ADDRESS.test(address)
    ? [...new Set([address, address.toLowerCase(), toChecksumAddress(address)])]
    : [address];
