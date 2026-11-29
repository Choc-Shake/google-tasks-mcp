# Google Tasks MCP (remote, Cloudflare Workers)

A remote MCP server that lets Claude add, edit, complete, delete, move and organize your
Google Tasks, from claude.ai on the web, phone, or desktop app. Runs free on Cloudflare Workers
and signs you in with Google OAuth. Only the Google account you set in `ALLOWED_EMAIL` can sign in.

No credentials live in this repo. Everything personal is stored as Cloudflare secrets.

## Tools
`list_tasklists`, `create_tasklist`, `rename_tasklist`, `delete_tasklist`, `list_tasks`, `get_task`,
`create_task`, `update_task`, `complete_task`, `move_task`, `delete_task`, `clear_completed`.
Delete and clear tools require `confirm: true`, and Claude is told to ask you first.

## Setup

### 1. Google Cloud
1. Go to <https://console.cloud.google.com/>, create a project.
2. **APIs & Services → Library**: enable **Google Tasks API**.
3. **APIs & Services → OAuth consent screen** (Google Auth Platform): choose *External*, fill in an app name,
   keep it in **Testing**, and add your own Google account under **Test users**.
4. **Credentials → Create credentials → OAuth client ID**, type **Web application**.
   Authorized redirect URI: `https://<your-worker>.<your-subdomain>.workers.dev/callback`
   (you get this URL after the first deploy; you can add it then).
5. Copy the client ID and client secret.

### 2. Cloudflare
```bash
npm install
npx wrangler login
npx wrangler kv namespace create OAUTH_KV   # paste the id into wrangler.jsonc
npx wrangler deploy                          # prints your workers.dev URL
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ALLOWED_EMAIL        # the Google account allowed to sign in
```

### 3. Claude
claude.ai → **Settings → Connectors → Add custom connector**, URL:
`https://<your-worker>.<your-subdomain>.workers.dev/mcp`. Click **Connect** and sign in with Google.
It then works on every device signed in to your Claude account.

Note: while the Google app is in *Testing*, Google expires the sign-in after 7 days; just reconnect.
