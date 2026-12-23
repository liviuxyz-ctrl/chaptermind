/** Version 1 uses a new random AES key per snapshot. Only this envelope may leave the panel. */
export interface Envelope {
  version: 1;
  iv: string;
  ciphertext: string;
}

export function validIv(iv: unknown): iv is string {
  return typeof iv === 'string' && /^[A-Za-z0-9_-]{16}$/.test(iv);
}

export function isEnvelope(value: unknown): value is Envelope {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return false;
  const { version, iv, ciphertext } = value as Envelope;
  return version === 1 && validIv(iv) && typeof ciphertext === 'string' &&
    ciphertext.length >= 24 && ciphertext.length <= 49152 && ciphertext.length % 4 !== 1 &&
    /^[A-Za-z0-9_-]+$/.test(ciphertext);
}
