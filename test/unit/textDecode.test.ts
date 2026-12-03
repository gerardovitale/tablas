import * as assert from 'assert';
import { decodeTextBytes, describeEncoding } from '../../src/textDecode';

const bytes = (...values: number[]) => Uint8Array.from(values);

describe('decodeTextBytes', () => {
  it('reads valid UTF-8, with or without a BOM (the BOM is not text)', () => {
    assert.deepStrictEqual(decodeTextBytes(new TextEncoder().encode('café')), { text: 'café', encoding: 'utf-8' });
    assert.deepStrictEqual(decodeTextBytes(bytes(0xef, 0xbb, 0xbf, 0x61)), { text: 'a', encoding: 'utf-8' });
  });

  it('reads UTF-16 by its byte-order mark, both byte orders', () => {
    assert.deepStrictEqual(decodeTextBytes(bytes(0xff, 0xfe, 0xe9, 0x00, 0x61, 0x00)), { text: 'éa', encoding: 'utf-16le' });
    assert.deepStrictEqual(decodeTextBytes(bytes(0xfe, 0xff, 0x00, 0xe9, 0x00, 0x61)), { text: 'éa', encoding: 'utf-16be' });
  });

  it('falls back to Windows-1252 when the bytes are not UTF-8, and says so', () => {
    const decoded = decodeTextBytes(bytes(0x4a, 0x6f, 0x73, 0xe9, 0x20, 0x80, 0x93));
    assert.deepStrictEqual(decoded, { text: 'José €“', encoding: 'windows-1252', fallback: true });
    assert.strictEqual(describeEncoding(decoded), 'Windows-1252 (not valid UTF-8)');
  });

  it('reads an empty file as empty UTF-8', () => {
    assert.deepStrictEqual(decodeTextBytes(bytes()), { text: '', encoding: 'utf-8' });
  });
});
