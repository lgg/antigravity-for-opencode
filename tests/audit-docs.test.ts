import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGY_V2_TOOL_SCHEMA } from "../src/agy-v2";
const read=(path:string)=>readFileSync(join(import.meta.dir,"..",path),"utf8");
test("all 21 model tiers are present in every documented invocation surface",()=>{
  const tiers=AGY_V2_TOOL_SCHEMA.properties.tier.enum;
  expect(tiers).toHaveLength(21);
  expect(new Set(tiers).size).toBe(21);
  for(const file of ["README.md","commands/agy.md","skills/opencode-agy/SKILL.md","scripts/agy-delegate.sh"]){
    const content=read(file);
    for(const tier of tiers)expect(content).toContain(tier);
  }
  expect(read("commands/agy.md")).toContain("OPENCODE_AGY_ALLOW_OTHER_MODELS=1");
  expect(read("skills/opencode-agy/SKILL.md")).toContain("Never delegate editing");
});
test("package metadata refers to the fork and keeps distinct entrypoints",()=>{
  const pkg=JSON.parse(read("package.json"));
  expect(pkg.repository.url).toContain("github.com/lgg/antigravity-for-opencode");
  expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(pkg.exports["."].import).toBe("./dist/index.js");
  expect(pkg.exports["./v1"].import).toBe("./dist/v1.js");
  expect(pkg.files).toContain("skills");
});
