/** Where the client's token comes from. The connection itself says nothing about who is signed in. */
export interface AuthClientAdapter {
  /** The backend's URL, before the first `getToken`. */
  init(baseUrl: string): void;

  /** The current token; null for nobody. Read before every `hello`. */
  getToken(): Promise<string | null>;

  /** Hear each new token, and null on sign-out. Returns the unsubscribe function. */
  onChange(callback: (token: string | null) => void): () => void;
}
