import * as path from "path";
import { ScannerPlatform } from "../interfaces";
import { nodePlatform } from "../scanner/nodePlatform";
import { pathKey } from "../utils";

export function indexPlatform(
  stagedContents: ReadonlyMap<string, string>,
  base: ScannerPlatform = nodePlatform,
): ScannerPlatform {
  const readFile = (filePath: string): string | undefined =>
    stagedContents.get(pathKey(path.resolve(filePath))) ??
    base.readFile(filePath);

  return {
    ...base,
    readFile,
    createCompilerHost: (options) => {
      const host = base.createCompilerHost(options);
      host.readFile = readFile;
      return host;
    },
  };
}
