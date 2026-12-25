/** Hashes driver ID tokens (RFID UIDs, app tokens) so raw identifiers never leave the edge. */
export interface TokenHasher {
  hash(rawToken: string): string;
  /**
   * A keyed, irreversible digest of an identifier, in lowercase base32 (a–z, 2–7), 10 characters
   * or more. Ingestion builds a vehicle ID's pseudonym from it (ADR 0013).
   */
  pseudonym(identifier: string): string;
}
