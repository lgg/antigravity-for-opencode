import { test, expect } from "bun:test";
import { setupV2Plugin } from "../src/agy-v2";
import { buildAgyArgs } from "../src/agy-runner";

test("review skill is registered once and keeps the fork's policy", async () => {
  const entries = new Map<string, any>();
  const editor = { get: (id: string) => entries.get(id), add: (s: any) => entries.set(s.id, s), update: (id: string, f: (s: any) => void) => f(entries.get(id)) };
  const ctx = { skill: { transform: async (f: any) => f(editor) } };
  await setupV2Plugin(ctx);
  await setupV2Plugin(ctx);
  expect(entries.size).toBe(1);
  const skill = entries.get("opencode-agy");
  expect(skill.content).toContain("Never delegate editing");
  expect(skill.content).toContain("OPENCODE_AGY_ALLOW_OTHER_MODELS=1");
  expect(skill.content).not.toMatch(/^---\s*$/m);
  expect(skill.content).toContain("## Failures and recovery");
  expect(skill.content).not.toMatch(/^name: opencode-agy$/m);
});

test("rejects prototype tiers and flag-shaped argument values", () => {
  expect(() => buildAgyArgs({prompt: "x", tier: "constructor" as any})).toThrow();
  expect(() => buildAgyArgs({prompt: "x", model: "--sandbox"})).toThrow();
  expect(() => buildAgyArgs({prompt: "x", conversation: "../bad"})).toThrow();
});


test("registers an executable command and visible tool idempotently", async () => {
  const tools: any[] = [], commands: any[] = [];
  const ctx = {tool: {transform: async (fn: any) => fn(tools)}, command: {transform: async (fn: any) => fn(commands)}};
  await setupV2Plugin(ctx);
  await setupV2Plugin(ctx);
  expect(tools).toHaveLength(1);
  expect(tools[0].options.codemode).toBe(false);
  expect(commands).toHaveLength(1);
  expect(typeof commands[0].execute).toBe("function");
  expect(commands[0].template).toBeUndefined();
});

test("stale built-in skill is refreshed and identical content is left untouched", async () => {
  const entry: any = { id:"opencode-agy", name:"opencode-agy", content:"old", path:"/stale", description:"old" };
  let updates=0, adds=0;
  const editor={get:()=>entry,add:()=>{adds++},update:(_id:string,fn:any)=>{updates++;fn(entry)}};
  const ctx={skill:{transform:async(fn:any)=>fn(editor)}};
  await setupV2Plugin(ctx);
  expect(updates).toBe(1);
  expect(entry.path).toBe("/builtin/opencode-agy/SKILL.md");
  expect(entry.content).toContain("Never delegate editing");
  await setupV2Plugin(ctx);
  expect(updates).toBe(1);
  expect(adds).toBe(0);
});

test("skill registry failure never prevents command and tool registration", async () => {
  const tools:any[]=[],commands:any[]=[];
  await setupV2Plugin({tool:{transform:async(fn:any)=>fn(tools)},command:{transform:async(fn:any)=>fn(commands)},skill:{transform:async()=>{throw new Error("unavailable editor")}}});
  expect(tools).toHaveLength(1);
  expect(typeof commands[0].execute).toBe("function");
});
