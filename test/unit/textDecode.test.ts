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

  it('maps every Windows-1252 byte the same on every runtime (not as Latin-1)', () => {
    // 0x80-0x9F, with the five bytes Windows-1252 leaves undefined kept as their own code point.
    const high = [
      0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8d, 0x017d, 0x8f,
      0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x9d, 0x017e, 0x0178,
    ];
    const input = [0xff]; // not valid UTF-8 on its own, so the fallback runs
    const expected = [0xff];
    for (let b = 0x80; b <= 0x9f; b++) {
      input.push(b);
      expected.push(high[b - 0x80]);
    }
    input.push(0x41, 0xa0, 0xe9, 0xfe);
    expected.push(0x41, 0xa0, 0xe9, 0xfe);
    const decoded = decodeTextBytes(Uint8Array.from(input));
    assert.strictEqual(decoded.encoding, 'windows-1252');
    assert.deepStrictEqual(Array.from(decoded.text, (ch) => ch.codePointAt(0)), expected);
  });

  it('decodes a Windows-1252 file larger than one chunk', () => {
    const big = new Uint8Array(20000).fill(0x80);
    big[0] = 0xe9;
    const decoded = decodeTextBytes(big);
    assert.strictEqual(decoded.text.length, 20000);
    assert.strictEqual(decoded.text, 'é' + '€'.repeat(19999));
  });

  it('reads an empty file as empty UTF-8', () => {
    assert.deepStrictEqual(decodeTextBytes(bytes()), { text: '', encoding: 'utf-8' });
  });
});
