import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Env, Props } from "./env";
import { GoogleHandler, refreshGoogleToken } from "./google-oauth";

const API = "https://tasks.googleapis.com/tasks/v1";
const DEFAULT_LIST = "@default";

const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});
const fail = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], isError: true });

const listId = z.string().optional().describe('Task list ID. Omit to use your default list ("My Tasks").');
const confirm = z
  .boolean()
  .describe("Must be true. Before calling, tell the user exactly what will be deleted and get their explicit OK.");

export class GoogleTasksMCP extends McpAgent<Env, unknown, Props> {
  server = new McpServer({ name: "Google Tasks", version: "1.0.0" });

  private async token(): Promise<string> {
    let p = this.props!;
    if (Date.now() > p.expiresAt - 60_000) {
      p = await refreshGoogleToken(this.env, p);
      await this.updateProps(p);
    }
    return p.accessToken;
  }

  private async api(method: string, path: string, body?: unknown, query?: Record<string, string | undefined>) {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${await this.token()}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Google Tasks API ${res.status}: ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  }

  private run(fn: () => Promise<unknown>) {
    return fn().then(ok, (e: Error) => fail(e.message));
  }

  async init() {
    const tool = <S extends z.ZodRawShape>(
      name: string,
      description: string,
      inputSchema: S,
      annotations: Record<string, boolean>,
      cb: (args: z.infer<z.ZodObject<S>>) => Promise<any>,
    ) => this.server.registerTool(name, { description, inputSchema: z.object(inputSchema) as any, annotations }, cb as any);
    const enc = encodeURIComponent;

    // ---- Task lists ----
    tool("list_tasklists", "List all of the user's Google Tasks lists.", {}, { readOnlyHint: true }, () =>
      this.run(async () => {
        const items: unknown[] = [];
        let pageToken: string | undefined;
        do {
          const r: any = await this.api("GET", "/users/@me/lists", undefined, { maxResults: "100", pageToken });
          items.push(...(r.items ?? []).map((l: any) => ({ id: l.id, title: l.title, updated: l.updated })));
          pageToken = r.nextPageToken;
        } while (pageToken);
        return items;
      }),
    );

    tool("create_tasklist", "Create a new task list.", { title: z.string() }, {}, ({ title }) =>
      this.run(() => this.api("POST", "/users/@me/lists", { title })),
    );

    tool("rename_tasklist", "Rename a task list.", { tasklist: z.string(), title: z.string() }, {}, ({ tasklist, title }) =>
      this.run(() => this.api("PATCH", `/users/@me/lists/${enc(tasklist)}`, { title })),
    );

    tool(
      "delete_tasklist",
      "Permanently delete a task list and every task in it. Always confirm with the user first.",
      { tasklist: z.string(), confirm },
      { destructiveHint: true },
      ({ tasklist, confirm }) =>
        confirm
          ? this.run(async () => (await this.api("DELETE", `/users/@me/lists/${enc(tasklist)}`), "Task list deleted."))
          : Promise.resolve(fail("Not deleted: ask the user to confirm, then call again with confirm=true.")),
    );

    // ---- Tasks ----
    tool(
      "list_tasks",
      "List tasks in a list. Subtasks have a 'parent'. Tasks are returned in their display order.",
      {
        tasklist: listId,
        showCompleted: z.boolean().optional().describe("Include completed tasks (default true)."),
        dueMin: z.string().optional().describe("RFC 3339 lower bound for due date."),
        dueMax: z.string().optional().describe("RFC 3339 upper bound for due date."),
      },
      { readOnlyHint: true },
      ({ tasklist, showCompleted, dueMin, dueMax }) =>
        this.run(async () => {
          const items: any[] = [];
          let pageToken: string | undefined;
          do {
            const r: any = await this.api("GET", `/lists/${enc(tasklist ?? DEFAULT_LIST)}/tasks`, undefined, {
              maxResults: "100",
              showCompleted: String(showCompleted ?? true),
              showHidden: String(showCompleted ?? true),
              dueMin,
              dueMax,
              pageToken,
            });
            items.push(...(r.items ?? []));
            pageToken = r.nextPageToken;
          } while (pageToken);
          return items
            .sort((a, b) => (a.position < b.position ? -1 : 1))
            .map(({ id, title, notes, status, due, completed, parent }) => ({ id, title, notes, status, due, completed, parent }));
        }),
    );

    tool("get_task", "Get one task's full details.", { tasklist: listId, task: z.string() }, { readOnlyHint: true }, ({ tasklist, task }) =>
      this.run(() => this.api("GET", `/lists/${enc(tasklist ?? DEFAULT_LIST)}/tasks/${enc(task)}`)),
    );

    tool(
      "create_task",
      "Create a task. Use 'parent' to make it a subtask and 'previous' to place it after a sibling.",
      {
        tasklist: listId,
        title: z.string(),
        notes: z.string().optional(),
        due: z.string().optional().describe("Due date, e.g. 2026-12-01 or RFC 3339. Google Tasks stores only the date."),
        parent: z.string().optional().describe("Parent task ID, to create a subtask."),
        previous: z.string().optional().describe("Sibling task ID to insert after. Omit to put it first."),
      },
      {},
      ({ tasklist, title, notes, due, parent, previous }) =>
        this.run(() =>
          this.api("POST", `/lists/${enc(tasklist ?? DEFAULT_LIST)}/tasks`, { title, notes, due: toDue(due) }, { parent, previous }),
        ),
    );

    tool(
      "update_task",
      "Change a task's title, notes, due date or status. Only the fields you pass are changed.",
      {
        tasklist: listId,
        task: z.string(),
        title: z.string().optional(),
        notes: z.string().optional(),
        due: z.string().nullable().optional().describe("New due date, or null to clear it."),
        status: z.enum(["needsAction", "completed"]).optional(),
      },
      {},
      ({ tasklist, task, title, notes, due, status }) =>
        this.run(() => {
          const body: Record<string, unknown> = {};
          if (title !== undefined) body.title = title;
          if (notes !== undefined) body.notes = notes;
          if (due !== undefined) body.due = due === null ? null : toDue(due);
          if (status !== undefined) {
            body.status = status;
            if (status === "needsAction") body.completed = null;
          }
          return this.api("PATCH", `/lists/${enc(tasklist ?? DEFAULT_LIST)}/tasks/${enc(task)}`, body);
        }),
    );

    tool("complete_task", "Mark a task as done.", { tasklist: listId, task: z.string() }, {}, ({ tasklist, task }) =>
      this.run(() => this.api("PATCH", `/lists/${enc(tasklist ?? DEFAULT_LIST)}/tasks/${enc(task)}`, { status: "completed" })),
    );

    tool(
      "move_task",
      "Reorder a task, make it a subtask (parent), un-nest it (omit parent), or move it to another list.",
      {
        tasklist: listId,
        task: z.string(),
        parent: z.string().optional().describe("New parent task ID. Omit to make it a top-level task."),
        previous: z.string().optional().describe("Sibling to place it after. Omit to move it to the top."),
        destinationTasklist: z.string().optional().describe("Move to this list instead."),
      },
      {},
      ({ tasklist, task, parent, previous, destinationTasklist }) =>
        this.run(() =>
          this.api("POST", `/lists/${enc(tasklist ?? DEFAULT_LIST)}/tasks/${enc(task)}/move`, undefined, {
            parent,
            previous,
            destinationTasklist,
          }),
        ),
    );

    tool(
      "delete_task",
      "Permanently delete a task. Always confirm with the user first.",
      { tasklist: listId, task: z.string(), confirm },
      { destructiveHint: true },
      ({ tasklist, task, confirm }) =>
        confirm
          ? this.run(async () => (await this.api("DELETE", `/lists/${enc(tasklist ?? DEFAULT_LIST)}/tasks/${enc(task)}`), "Task deleted."))
          : Promise.resolve(fail("Not deleted: ask the user to confirm, then call again with confirm=true.")),
    );

    tool(
      "clear_completed",
      "Hide all completed tasks in a list (they disappear from the list view). Confirm with the user first.",
      { tasklist: listId, confirm },
      { destructiveHint: true },
      ({ tasklist, confirm }) =>
        confirm
          ? this.run(async () => (await this.api("POST", `/lists/${enc(tasklist ?? DEFAULT_LIST)}/clear`), "Completed tasks cleared."))
          : Promise.resolve(fail("Not cleared: ask the user to confirm, then call again with confirm=true.")),
    );
  }
}

/** Google Tasks wants RFC 3339; accept plain YYYY-MM-DD too. */
function toDue(due?: string) {
  if (!due) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(due) ? `${due}T00:00:00.000Z` : due;
}

let provider: OAuthProvider<Env> | undefined;
const makeProvider = (origin: string) =>
  new OAuthProvider<Env>({
  resourceMetadata: { resource: `${origin}/mcp` },
  apiRoute: "/mcp",
  apiHandler: GoogleTasksMCP.serve("/mcp") as any,
  defaultHandler: GoogleHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  // Keep the Google token fresh whenever Claude refreshes its own token.
  tokenExchangeCallback: async ({ grantType, props, env }) => {
    if (grantType !== "refresh_token") return;
    const next = await refreshGoogleToken(env, props as Props);
    return { newProps: next, accessTokenProps: next, accessTokenTTL: Math.floor((next.expiresAt - Date.now()) / 1000) - 60 };
  },
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    provider ??= makeProvider(new URL(request.url).origin);
    return provider.fetch(request, env, ctx);
  },
};
