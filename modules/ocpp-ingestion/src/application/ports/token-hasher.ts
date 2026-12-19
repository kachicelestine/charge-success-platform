/** Hashes driver ID tokens (RFID UIDs, app tokens) so raw identifiers never leave the edge. */
export interface TokenHasher {
  hash(rawToken: string): string;
}
