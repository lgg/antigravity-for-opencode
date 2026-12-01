import { test, expect } from "bun:test";
import { writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgyError, scrubSecrets, buildAgyArgs, isValidConversationId, parseConversationIdFromLog, runAgy, validateCommandLength } from "../src/agy-runner";
import { AGY_V2_TOOL_SCHEMA, setupV2Plugin } from "../src/agy-v2";
import { upsertRegistryEntry } from "../src/agy-command";

const stream = (text: string) => new ReadableStream<Uint8Array>({start(c) {c.enqueue(new TextEncoder().encode(text));c.close();}});
function fake(stdout: string, stderr = "", code = 0) {
  return {stdin:{end() {}},stdout:stream(stdout),stderr:stream(stderr),exited:Promise.resolve(code),kill() {}};
}
const json = (response = "ok") => JSON.stringify({status:"SUCCESS",response});

test("strict runtime boundaries reject coercible tier, null sandbox and NUL prompt", async () => {
  expect(() => buildAgyArgs({prompt:"review",tier:["flash-3.8-med"] as any})).toThrow(AgyError);
  expect(() => buildAgyArgs({prompt:"review\0hidden"})).toThrow(AgyError);
  await expect(runAgy({prompt:"review",analysisOnly:true,sandbox:null as any}, (() => {throw Error("unexpected spawn");}) as any)).rejects.toMatchObject({code:"INVALID_ARGUMENT"});
});
test("command-line guard preserves ordinary text and reports oversize without a CLI crash", () => {
  expect(() => validateCommandLength(["agy","-p","x".repeat(10_000)],"win32")).not.toThrow();
  expect(() => validateCommandLength(["agy","-p","x".repeat(31_000)],"win32")).toThrow(AgyError);
  expect(() => validateCommandLength(["agy","-p","x".repeat(130_000)],"linux")).toThrow(AgyError);
});
test("conversation parsing prefers latest valid marker, not project id or secrets", () => {
  expect(parseConversationIdFromLog('conversationID="decoy-123"\nconversationID="real-456"')).toBe("real-456");
  expect(parseConversationIdFromLog("Conversation using project ID: project-123")).toBeUndefined();
  expect(isValidConversationId("ghp_abcdefghij")).toBe(false);
  expect(isValidConversationId("abc")).toBe(false);
});
test("bounded log read excludes a decoy outside the last 64KiB", async () => {
  const result = await runAgy({prompt:"review"}, ((args:string[]) => {
    writeFileSync(args[args.indexOf("--log-file")+1]!, 'conversationID="old-123"\n' + "x".repeat(70_000));
    expect(args.at(-2)).toBe("-p");
    return fake("ok");
  }) as any);
  expect(result.conversationId).toBeUndefined();
});
test("JSON failure retains valid session id, diagnostics cannot silently overflow", async () => {
  await expect(runAgy({prompt:"review",analysisOnly:true}, (() => fake(JSON.stringify({status:"WAITING",conversation_id:"session-123"}))) as any)).rejects.toMatchObject({code:"AGY_STATUS_WAITING",details:{conversationId:"session-123"}});
  await expect(runAgy({prompt:"review",analysisOnly:true}, (() => fake(json(),"x".repeat(33_000)+"\npermission denied")) as any)).rejects.toMatchObject({code:"OUTPUT_LIMIT"});
});
test("pre-aborted request never launches child", async () => {
  const controller = new AbortController();controller.abort();
  let spawned=false;
  await expect(runAgy({prompt:"review",signal:controller.signal}, (() => {spawned=true;return fake(json());}) as any)).rejects.toMatchObject({code:"CANCELLED"});
  expect(spawned).toBe(false);
});
test("hung child and inherited pipes cannot block indefinitely", async () => {
  let signals:string[]=[];
  const child = {stdin:{end() {}}, stdout:new ReadableStream<Uint8Array>({start(){}}),stderr:new ReadableStream<Uint8Array>({start(){}}),exited:new Promise<number>(()=>{}),kill(sig:string){signals.push(sig);}};
  await expect(runAgy({prompt:"review",timeout:"1ms"}, (()=>child) as any)).rejects.toMatchObject({code:"TIMEOUT"});
  expect(signals).toEqual(["SIGTERM","SIGKILL"]);
}, 7_000);
test("registry can repair stale template entries and retries failed adds", async () => {
  const commands = new Map<string,any>([["agy",{template:"legacy"}],["other",{execute(){}}]]);
  await setupV2Plugin({command:{transform:async(fn:any)=>fn(commands)}});
  expect(typeof commands.get("agy").execute).toBe("function");
  expect(commands.size).toBe(2);
  let attempts=0;
  const editor={add(){if(++attempts===1)throw Error("transient");}};
  expect(()=>upsertRegistryEntry(editor,"agy",{},()=>false)).toThrow();
  upsertRegistryEntry(editor,"agy",{},()=>false);
  expect(attempts).toBe(2);
  expect(AGY_V2_TOOL_SCHEMA.additionalProperties).toBe(false);
});


test("quoted multi-word secrets and embedded URL credentials are redacted", () => {
  const cleaned = scrubSecrets('PASSWORD="first second third" DATABASE_URL="postgres://user:fixture@host/db"');
  expect(cleaned).not.toContain("first");
  expect(cleaned).not.toContain("second");
  expect(cleaned).not.toContain("third");
  expect(cleaned).not.toContain("fixture");
});
test("non-model AGY_ERROR is not misclassified as MODEL_NOT_FOUND", async () => {
  await expect(runAgy({prompt:"review"}, (() => fake("",'AGY_ERROR {"message":"internal failure"}',1)) as any)).rejects.toMatchObject({code:"AGY_FAILED"});
});
test("native subprocess round-trip with real pipes, filtered environment and temp cwd", async () => {
  const fixtureDir=mkdtempSync(join(tmpdir(),"agy-native-fixture-"));
  const file=join(fixtureDir,"stub.ts");
  let childDir="";
  const previous=process.env.AUDIT_PRIVATE_SECRET;
  try {
    process.env.AUDIT_PRIVATE_SECRET="private-fixture";
    writeFileSync(file, 'const args=process.argv.slice(2); console.log(JSON.stringify({status:"SUCCESS",response:JSON.stringify({cwd:process.cwd(),sandbox:args.includes("--sandbox"),inherited:process.env.AUDIT_PRIVATE_SECRET??null,prompt:args.at(-1),lastFlag:args.at(-2)}),conversation_id:"native-123"}));');
    const result=await runAgy({prompt:"review native fixture",analysisOnly:true}, ((argv:string[],options:any) => {
      childDir=options.cwd;
      return Bun.spawn([process.execPath,file,...argv.slice(1)],options);
    }) as any);
    const response=JSON.parse(result.stdout);
    expect(response.cwd.toLowerCase()).toBe(childDir.toLowerCase());
    expect(response.sandbox).toBe(true);
    expect(response.inherited).toBe(null);
    expect(response.prompt).toContain("review native fixture");
    expect(response.lastFlag).toBe("-p");
    expect(result.conversationId).toBe("native-123");
    expect(existsSync(childDir)).toBe(false);
  } finally {
    if(previous===undefined)delete process.env.AUDIT_PRIVATE_SECRET;
    else process.env.AUDIT_PRIVATE_SECRET=previous;
    rmSync(fixtureDir,{recursive:true,force:true});
  }
}, 15_000);
