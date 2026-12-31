import * as fs from "fs";

describe("results webview asset", () => {
  const script = fs.readFileSync("src/webview/assets/main.js", "utf8");

  it("registers the document click listener once", () => {
    expect(script.match(/document\.addEventListener\('click'/g)).toHaveLength(1);
  });

  it("groups rows by the same key the filters keep", () => {
    const source = (name: string): string => {
      const start = script.indexOf(`  function ${name}(`);
      return script.slice(start, script.indexOf("\n  }", start) + 4);
    };
    const { buildGroups, groupKeyFor } = new Function(
      `${source("groupKeyFor")}\n${source("buildGroups")}\nreturn { buildGroups, groupKeyFor };`,
    )();
    const declaration = { name: "old", filePath: "/a.ts", line: 3 };
    const items = [
      { ...declaration, kind: "function" },
      { name: "old", filePath: "/b.ts", line: 9, kind: "usage", deprecatedDeclaration: declaration },
      { name: "old", filePath: "/a.ts", line: 20, kind: "method" },
    ];

    const groups: Array<{ key: string }> = buildGroups(items);

    expect(groups).toHaveLength(2);
    expect(items.map(groupKeyFor)).toEqual([groups[0].key, groups[0].key, groups[1].key]);
  });

  it("escapes usage file names and paths before rendering HTML", () => {
    expect(script).toContain("${escapeHtml(usage.fileName)}");
    expect(script).toContain("${escapeHtml(usage.filePath)}");
    expect(script).not.toContain("<strong>${usage.fileName}</strong>");
    expect(script).not.toContain("<small>${usage.filePath}</small>");
  });
});
