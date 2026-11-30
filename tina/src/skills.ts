import {z} from 'zod';
import {audit} from './store.js';
import type {Org, User} from './types.js';

export interface ToolResult { text: string; data?: unknown; isError?: boolean }
export interface TinaTool {
  name: string; title: string; description: string; write: boolean;
  /** zod raw shape; empty object for no arguments */
  input: z.ZodRawShape;
  /** a ready-made JSON Schema, for tools defined elsewhere (the portal); when set it is used instead of `input` */
  schema?: Record<string, unknown>;
  run: (args: any) => ToolResult | Promise<ToolResult>;
}
/** Who a tool runs for. The user is the verified sender; a tool never takes "who am I" as an argument. */
export interface ToolCtx { org: Org; user: User; channel?: string }
/** A skill is a set of tools built for one identified person. Return [] when that person's role should not have them. */
export type Skill = (ctx: ToolCtx) => TinaTool[];

/**
 * Wraps a tool body so every write, and every refusal or failure, lands in the audit log.
 * Check permissions inside `body` and throw to refuse: rules live in code, not in the prompt.
 */
export function tool(ctx: ToolCtx, name: string, title: string, description: string, write: boolean, input: z.ZodRawShape, body: (a: any) => ToolResult | Promise<ToolResult>): TinaTool {
  const {user, channel = 'local'} = ctx;
  return {name, title, description, write, input, run: async (args: any): Promise<ToolResult> => {
    try {
      const res = await body(args);
      if (write) audit({at: new Date().toISOString(), user: user.id, role: user.role, tool: `${channel}:${name}`, args, ok: true, result: res.text.slice(0, 300)});
      return res;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      audit({at: new Date().toISOString(), user: user.id, role: user.role, tool: `${channel}:${name}`, args, ok: false, error: msg});
      return {text: msg, isError: true};
    }
  }};
}

const basics: Skill = (ctx) => [
  tool(ctx, 'whoami', 'Current user', 'Returns the verified identity and role of the person you are talking to. Call it before answering a question about what they are allowed to do.', false, {}, () => ({text: `${ctx.user.name} (${ctx.user.id}) | role ${ctx.user.role}`})),
];

/**
 * ── Skills are registered here ─────────────────────────────────────────────────────────────
 * Tina's job-specific abilities are not built yet. To add one, write a module that exports a
 * `Skill` (see `basics` above and `core/outboxTools.ts`) and add it to this list. Every tool it
 * returns is offered to the model for that person, on every channel, with the same audit trail.
 */
export const SKILLS: Skill[] = [basics];

export const buildSkills = (ctx: ToolCtx): TinaTool[] => SKILLS.flatMap((s) => s(ctx));
