import { Hono } from "hono";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { GOOGLE_SCOPES, type Env, type Props } from "./env";

const app = new Hono<{ Bindings: Env }>();
const STATE_TTL = 600;

app.get("/", (c) => c.text("Google Tasks MCP server. Connect it to Claude at /mcp."));

// Claude sends the user here; we forward them to Google.
app.get("/authorize", async (c) => {
  const oauthReq = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  if (!oauthReq.clientId) return c.text("Invalid request", 400);

  const state = crypto.randomUUID();
  await c.env.OAUTH_KV.put(`state:${state}`, JSON.stringify(oauthReq), { expirationTtl: STATE_TTL });

  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: c.env.GOOGLE_CLIENT_ID,
    redirect_uri: new URL("/callback", c.req.url).href,
    response_type: "code",
    scope: GOOGLE_SCOPES,
    access_type: "offline",
    prompt: "consent",
    state,
  }).toString();
  return c.redirect(url.href);
});

// Google sends the user back here.
app.get("/callback", async (c) => {
  const state = c.req.query("state");
  const code = c.req.query("code");
  if (!state || !code) return c.text("Missing code or state", 400);

  const stored = await c.env.OAUTH_KV.get(`state:${state}`);
  if (!stored) return c.text("Sign-in expired or invalid. Try connecting again.", 400);
  await c.env.OAUTH_KV.delete(`state:${state}`);
  const oauthReq = JSON.parse(stored) as AuthRequest;

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: c.env.GOOGLE_CLIENT_ID,
      client_secret: c.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: new URL("/callback", c.req.url).href,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) return c.text("Google token exchange failed", 502);
  const tokens = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
  };
  if (!tokens.refresh_token) return c.text("Google did not return a refresh token. Try again.", 502);

  const userRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const user = (await userRes.json()) as { email?: string; email_verified?: boolean };
  const allowed = (c.env.ALLOWED_EMAIL ?? "").trim().toLowerCase();
  if (!allowed || !user.email || !user.email_verified || user.email.toLowerCase() !== allowed) {
    return c.text("This Google account is not allowed to use this server.", 403);
  }

  const props: Props = {
    email: user.email,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + tokens.expires_in * 1000,
  };
  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: oauthReq,
    userId: user.email,
    metadata: { label: "Google Tasks" },
    scope: oauthReq.scope,
    props,
  });
  return c.redirect(redirectTo);
});

export const GoogleHandler = app;

/** Get a fresh Google access token from the stored refresh token. */
export async function refreshGoogleToken(env: Env, props: Props): Promise<Props> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: props.refreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`Google token refresh failed (${res.status})`);
  const t = (await res.json()) as { access_token: string; expires_in: number; refresh_token?: string };
  return {
    ...props,
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? props.refreshToken,
    expiresAt: Date.now() + t.expires_in * 1000,
  };
}
