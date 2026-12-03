/**
 * Decoding a text file's bytes without guessing wrong silently. Kept free of any `vscode` import
 * so it can be unit-tested from `test/unit/`.
 *
 * A byte-order mark decides (UTF-8, UTF-16 LE/BE). Without one the bytes must be valid UTF-8;
 * anything else is read as Windows-1252, the encoding Excel on Windows writes "CSV" in (a
 * superset of Latin-1 for every printable byte), and the caller tells the user so. Decoding as
 * UTF-8 regardless, as before, turned `José` from such a file into `Jos�` with no sign of why.
 */

export type TextEncodingName = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252';

export interface DecodedText {
  text: string;
  encoding: TextEncodingName;
  /** True when the encoding was a fallback, not declared by a BOM or proven by valid UTF-8. */
  fallback?: boolean;
}

export function decodeTextBytes(bytes: Uint8Array): DecodedText {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'utf-8' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes), encoding: 'utf-16le' };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: decodeUtf16be(bytes), encoding: 'utf-16be' };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
  } catch {
    return { text: decodeWindows1252(bytes), encoding: 'windows-1252', fallback: true };
  }
}

/** A name for the encoding as people know it, for the table's source note. */
export function describeEncoding(decoded: DecodedText): string {
  switch (decoded.encoding) {
    case 'utf-8':
      return 'UTF-8';
    case 'utf-16le':
      return 'UTF-16 LE';
    case 'utf-16be':
      return 'UTF-16 BE';
    case 'windows-1252':
      return decoded.fallback ? 'Windows-1252 (not valid UTF-8)' : 'Windows-1252';
  }
}

function decodeUtf16be(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-16be').decode(bytes);
  } catch {
    // A runtime without ICU's UTF-16 BE: swap the byte pairs and read them as LE.
    const swapped = new Uint8Array(bytes.length - (bytes.length % 2));
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      swapped[i] = bytes[i + 1];
      swapped[i + 1] = bytes[i];
    }
    return new TextDecoder('utf-16le').decode(swapped);
  }
}

/** The 0x80-0x9F block of Windows-1252, which is where it differs from Latin-1 (undefined bytes stay as-is). */
const CP1252_HIGH = [
  0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8d, 0x017d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x9d, 0x017e, 0x0178,
];

/**
 * Not through `TextDecoder('windows-1252')`: some Node versions (seen on 20.20.2, the CI runner's)
 * accept that label without throwing but decode it as ISO-8859-1, turning 0x80-0x9F (`€`, `“`,
 * `”`, `–`, ...) into C1 control characters. Instead: Node's native Latin-1 decode (every byte is
 * its own code point), then only 0x80-0x9F remapped. About as fast as the native decoder on a
 * large file; a per-byte JS map was ~10x slower, on the shared extension-host thread.
 */
export function decodeWindows1252(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString('latin1')
    .replace(/[\x80-\x9f]/g, (ch) => String.fromCharCode(CP1252_HIGH[ch.charCodeAt(0) - 0x80]));
}
