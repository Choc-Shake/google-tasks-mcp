import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  OAUTH_KV: KVNamespace;
  MCP_OBJECT: DurableObjectNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** Only this Google account may sign in. Set as a secret, never in code. */
  ALLOWED_EMAIL: string;
}

/** Stored (encrypted) with each grant by the OAuth provider. */
export type Props = {
  email: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
};

export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/tasks",
].join(" ");
