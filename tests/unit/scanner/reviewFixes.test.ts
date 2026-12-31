import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Scanner } from "../../../src/scanner/scanner";
import { DeprecatedItem, DeprecatedTrackerConfig } from "../../../src/interfaces";

const ignore = { isFileIgnored: () => false, isMethodIgnored: () => false };
const strict = { strict: true, noEmit: true, target: "es2020" };

let root: string;

const write = (relative: string, text: string): void => {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
};

const scanner = (config: DeprecatedTrackerConfig = {}): Scanner =>
  new Scanner(ignore, undefined, { trustedPackages: [], ...config });

const usages = (items: DeprecatedItem[]): string[] =>
  items
    .filter((item) => item.kind === "usage")
    .map(
      (item) =>
        `${path.relative(root, item.filePath).split(path.sep).join("/")}:${item.line}:${item.name}`,
    )
    .sort();

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "dt-review-"));
  write("package.json", "{}");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("scanner fixes from the deep review", () => {
  it("does not report a call to a healthy overload, and reports the deprecated one once", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write(
      "src/lib.ts",
      "/** @deprecated string form */\nexport function over(x: string): void;\nexport function over(x: number): void;\nexport function over(x: unknown) { void x; }\n",
    );
    write("src/use.ts", 'import { over } from "./lib";\nover(1);\nover("a");\n');

    expect(usages(await scanner().scanProject(root))).toEqual(["src/use.ts:3:over"]);
  });

  it("reports an overloaded import only when every overload is deprecated", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write(
      "src/lib.ts",
      "export const api = {\n  /** @deprecated a */\n  m(x: string): void;\n  /** @deprecated b */\n  m(x: number): void;\n} as unknown as { /** @deprecated a */ m(x: string): void; /** @deprecated b */ m(x: number): void };\n/** @deprecated a */\nexport function both(x: string): void;\n/** @deprecated b */\nexport function both(x: number): void;\n/** @deprecated c */\nexport function both(x: unknown) { void x; }\n",
    );
    write("src/use.ts", 'import { both } from "./lib";\nboth(1);\nconst ref = both;\nvoid ref;\n');

    expect(usages(await scanner().scanProject(root))).toEqual([
      "src/use.ts:1:both",
      "src/use.ts:2:both",
      "src/use.ts:3:both",
    ]);
  });

  it("does not blame an overriding method for one deprecated overload of its parent", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write(
      "src/lib.ts",
      "export interface Base {\n  sub(a?: string): void;\n  /** @deprecated pass one argument */\n  sub(a: string, b: string): void;\n}\nexport interface Child extends Base {\n  sub(a?: string): void;\n}\n",
    );
    write("src/use.ts", 'import { Child } from "./lib";\ndeclare const child: Child;\nchild.sub("a");\n');

    expect(usages(await scanner().scanProject(root))).toEqual([]);
  });

  it("reports an overriding method when every overload of its parent is deprecated", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write(
      "src/lib.ts",
      "export interface Base {\n  /** @deprecated gone */\n  sub(a?: string): void;\n  /** @deprecated gone too */\n  sub(a: string, b: string): void;\n}\nexport interface Child extends Base {\n  sub(a?: string): void;\n}\n",
    );
    write("src/use.ts", 'import { Child } from "./lib";\ndeclare const child: Child;\nchild.sub("a");\n');

    expect(usages(await scanner().scanProject(root))).toContain("src/use.ts:3:sub");
  });

  it("reports every dependency until a project opts into suppressing one", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: { ...strict, module: "commonjs" }, include: ["src"] }));
    write("node_modules/rxjs/package.json", '{"name":"rxjs","types":"index.d.ts"}');
    write("node_modules/rxjs/index.d.ts", "/** @deprecated gone */\nexport declare function pluck(): void;\n");
    write("src/use.ts", 'import { pluck } from "rxjs";\npluck();\n');

    expect(usages(await new Scanner(ignore).scanProject(root))).toContain("src/use.ts:2:pluck");

    const suppressing = scanner({ trustedPackages: ["rxjs"] });
    expect(usages(await suppressing.scanProject(root))).toEqual([]);
    expect(suppressing.getSuppressedCounts().get("rxjs")).toBeGreaterThan(0);
  });

  it("keeps {@link} targets in the reason", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write("src/lib.ts", "/** @deprecated Use {@link fresh} instead. */\nexport function old(): void {}\nexport function fresh(): void {}\n");

    const [declaration] = await scanner().scanProject(root);
    expect(declaration.deprecationReason).toBe("Use {@link fresh} instead.");
  });

  it("finds anonymous default exports, shorthand properties and constant keys", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write("src/anon.ts", "/** @deprecated */\nexport default function () {}\n");
    write("src/obj.ts", "/** @deprecated */\nexport function legacy(): void {}\nexport const o = { legacy };\n");
    write(
      "src/key.ts",
      'export const api = {\n  /** @deprecated */\n  old: 1,\n  /** @deprecated */\n  0: 2,\n};\nconst key = "old";\nconst index = 0;\nexport const v = api[key];\nexport const w = api[index];\n',
    );
    write("src/use.ts", 'import anon from "./anon";\nanon();\n');

    expect(usages(await scanner().scanProject(root))).toEqual([
      "src/key.ts:10:0",
      "src/key.ts:9:old",
      "src/obj.ts:3:legacy",
      "src/use.ts:1:anon",
      "src/use.ts:2:anon",
    ]);
  });

  it("matches patterns against the path inside the project, not where it is checked out", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src", "../outside"] }));
    write("src/lib.ts", "/** @deprecated */\nexport function old(): void {}\n");
    write("src/use.ts", 'import { old } from "./lib";\nold();\n');
    fs.mkdirSync(path.join(root, "..", "outside"), { recursive: true });

    const items = await scanner({ excludePatterns: ["**/test/**", "/no/such/absolute/**"] }).scanProject(root);

    expect(usages(items)).toEqual(["src/use.ts:1:old", "src/use.ts:2:old"]);
  });

  it("matches files outside the project root against their full path", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "dt-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "shared.ts"), "/** @deprecated */\nexport function shared(): void {}\nshared();\n");
      write("tsconfig.json", JSON.stringify({ compilerOptions: strict, files: [path.join(outside, "shared.ts")] }));

      const kept = await scanner({ excludePatterns: ["**/nothing/**"] }).scanProject(root);
      const dropped = await scanner({ excludePatterns: ["**/shared.ts"] }).scanProject(root);

      expect(kept.length).toBe(2);
      expect(dropped.length).toBe(0);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("still reports usages of code declared outside includePatterns", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src", "lib"] }));
    write("lib/legacy.ts", "/** @deprecated */\nexport function old(): void {}\n");
    write("src/app.ts", 'import { old } from "../lib/legacy";\nold();\n');

    const items = await scanner({ includePatterns: ["src/**/*.ts"] }).scanProject(root);

    expect(usages(items)).toEqual(["src/app.ts:1:old", "src/app.ts:2:old"]);
  });

  it("prefers the nearest tsconfig for a file two configs share", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict }));
    write(
      "packages/app/tsconfig.json",
      JSON.stringify({ compilerOptions: { ...strict, baseUrl: ".", paths: { "@lib/*": ["src/lib/*"] } }, include: ["src"] }),
    );
    write("packages/app/src/lib/api.ts", "/** @deprecated */\nexport function old(): void {}\n");
    write("packages/app/src/use.ts", "import { old } from '@lib/api';\nold();\n");

    expect(usages(await scanner().scanProject(root))).toEqual([
      "packages/app/src/use.ts:1:old",
      "packages/app/src/use.ts:2:old",
    ]);
  });

  it("scans every file of a folder, not only those a nested tsconfig owns", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["packages"] }));
    write("packages/lib.ts", "/** @deprecated */\nexport function old(): void {}\n");
    write("packages/a/tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write("packages/a/src/x.ts", "import { old } from '../../lib';\nold();\n");
    write("packages/b/src/y.ts", "import { old } from '../../lib';\nold();\n");

    const items = await scanner().scanFolder(root, path.join(root, "packages"));

    expect(usages(items).filter((entry) => entry.endsWith(":2:old"))).toEqual([
      "packages/a/src/x.ts:2:old",
      "packages/b/src/y.ts:2:old",
    ]);
  });

  it("picks up an edit to an extended base config on the next scan", async () => {
    const base = (target: string): string =>
      JSON.stringify({ compilerOptions: { ...strict, baseUrl: ".", paths: { "@lib": [target] } } });
    write("tsconfig.base.json", base("src/v1.ts"));
    write("tsconfig.json", JSON.stringify({ extends: "./tsconfig.base.json", include: ["src"] }));
    write("src/v1.ts", "export function api(): void {}\n");
    write("src/v2.ts", "/** @deprecated */\nexport function api(): void {}\n");
    write("src/use.ts", "import { api } from '@lib';\napi();\n");
    const shared = scanner();

    expect(usages(await shared.scanProject(root))).toEqual([]);
    write("tsconfig.base.json", base("src/v2.ts"));
    fs.utimesSync(path.join(root, "tsconfig.base.json"), new Date(), new Date(Date.now() + 5000));

    expect(usages(await shared.scanProject(root))).toEqual(["src/use.ts:1:api", "src/use.ts:2:api"]);
  });

  it("leaves nested build output out of the built-in JavaScript config", async () => {
    write("packages/a/src/index.js", "/** @deprecated */\nexport function old() {}\nold();\n");
    write("packages/a/dist/index.js", "/** @deprecated */\nexport function old() {}\nold();\n");

    expect(usages(await scanner().scanProject(root))).toEqual(["packages/a/src/index.js:3:old"]);
  });

  it("reports a deprecated property read through destructuring shorthand", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write(
      "src/lib.ts",
      "export interface Api {\n  /** @deprecated */\n  old: string;\n  fresh: string;\n  0: string;\n}\nexport declare const api: Api;\n",
    );
    write(
      "src/use.ts",
      [
        'import { api } from "./lib";',
        "const { old } = api;",
        "const { old: renamed, ...rest } = api;",
        "for (const { old: each } of [api]) void each;",
        "const { inner: { old: deep } } = { inner: api };",
        "const { fresh } = api;",
        "const [first] = [api];",
        'const key = "fresh" as const;',
        "const { [key]: computed } = api;",
        "void [old, renamed, rest, deep, fresh, first, computed];",
      ].join("\n"),
    );

    expect(usages(await scanner().scanProject(root))).toEqual([
      "src/use.ts:2:old",
      "src/use.ts:3:old",
      "src/use.ts:4:old",
      "src/use.ts:5:old",
    ]);
  });

  it("judges element access, destructuring and merged namespaces by the overload in use", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write(
      "src/lib.ts",
      "export interface Api {\n  /** @deprecated string form */\n  method(x: string): void;\n  method(x: number): void;\n  /** @deprecated */\n  gone(): void;\n}\nexport declare const api: Api;\n/** @deprecated string form */\nexport function over(x: string): void;\nexport function over(x: number): void;\nexport function over(x: unknown) { void x; }\nexport namespace over { export const extra = 1; }\n",
    );
    write(
      "src/use.ts",
      [
        'import { api, over } from "./lib";',
        'api["method"](1);',
        'api["method"]("a");',
        'api["gone"]();',
        "const { method, gone } = api;",
        "over(1);",
        'over("a");',
        "void [over.extra, over, method, gone];",
      ].join("\n"),
    );

    expect(usages(await scanner().scanProject(root))).toEqual([
      "src/use.ts:3:method",
      "src/use.ts:4:gone",
      "src/use.ts:5:gone",
      "src/use.ts:7:over",
    ]);
  });

  it("reports the index signature only for keys that have no property of their own", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write(
      "src/use.ts",
      'interface Bag {\n  /** @deprecated */\n  [key: string]: string;\n  known: string;\n}\ndeclare const bag: Bag;\nvoid bag["known"];\nvoid bag["other"];\n',
    );

    expect(usages(await scanner().scanProject(root))).toEqual(["src/use.ts:8:other"]);
  });

  it("tells a type from a value that shares its name", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write(
      "src/lib.ts",
      [
        "/** @deprecated */",
        "export interface OldType { a: string }",
        'export const OldType = { a: "x" };',
        "export interface OldValue { a: string }",
        "/** @deprecated */",
        'export const OldValue = { a: "x" };',
        "/** @deprecated */",
        "export interface Neither { a: string }",
        "/** @deprecated */",
        'export const Neither = { a: "x" };',
      ].join("\n"),
    );
    write(
      "src/use.ts",
      [
        'import { OldType, OldValue, Neither } from "./lib";',
        "export const a: OldType = OldType;",
        "export const b: OldValue = OldValue;",
        "export const c: Neither = Neither;",
        "export type D = typeof OldType;",
        'export { OldType, OldValue } from "./lib";',
      ].join("\n"),
    );

    const found = (await scanner().scanProject(root))
      .filter((item) => item.kind === "usage")
      .map((item) => `${item.fileName}:${item.line}:${item.character}`)
      .sort();
    expect(found).toEqual(["use.ts:1:29", "use.ts:2:17", "use.ts:3:28", "use.ts:4:17", "use.ts:4:27"]);
  });

  it("matches a suppressed package to its @types package", async () => {
    write(
      "tsconfig.json",
      JSON.stringify({ compilerOptions: { ...strict, module: "commonjs", types: [] }, include: ["src"] }),
    );
    for (const name of ["plain", "scope__pkg", "other"]) {
      write(`node_modules/@types/${name}/package.json`, `{"name":"@types/${name}","version":"1.0.0","types":"index.d.ts"}`);
      write(`node_modules/@types/${name}/index.d.ts`, "/** @deprecated */\nexport declare function old(): void;\n");
    }
    write(
      "src/use.ts",
      'import * as a from "plain";\nimport * as b from "@scope/pkg";\nimport * as c from "other";\na.old();\nb.old();\nc.old();\n',
    );
    const lines = async (trustedPackages: string[]): Promise<string[]> =>
      usages(await scanner({ trustedPackages }).scanProject(root));

    expect(await lines([])).toHaveLength(3);
    expect(await lines(["plain", "@scope/pkg"])).toEqual(["src/use.ts:6:old"]);
    expect(await lines(["@scope"])).toEqual(["src/use.ts:4:old", "src/use.ts:6:old"]);
    expect(await lines(["@types"])).toEqual([]);
  });

  it("keeps each Svelte component in its own scope", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: strict, include: ["src"] }));
    write("src/A.svelte", '<script lang="ts">\n  /** @deprecated */\n  function old(): void {}\n</script>\n');
    write("src/B.svelte", '<script lang="ts">\n  function old(): void {}\n  old();\n</script>\n');

    expect(usages(await scanner({ scanTemplates: true }).scanProject(root))).toEqual([]);
  });
});
