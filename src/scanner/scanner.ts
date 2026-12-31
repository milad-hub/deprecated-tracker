import * as path from "path";
import * as ts from "typescript";
import { ERROR_MESSAGES, MAX_CACHED_PROGRAMS } from "../constants";
import {
  CustomTagSource,
  DEFAULT_CONFIG,
  DeprecatedItem,
  DeprecatedItemKind,
  DeprecatedTrackerConfig,
  DeprecationSchedule,
  IgnoreChecker,
  ScannerPlatform,
} from "../interfaces";
import { pathKey } from "../utils/pathKey";
import { PathUtils } from "../utils/pathUtils";
import { parseDeprecationSchedule } from "../utils/urgencyParser";
import { matchesPattern } from "../utils/patternMatcher";
import { SKIPPED_DIRECTORIES, findAllConfigFiles } from "./configDiscovery";
import {
  SCRIPT_BLOCK_EXTENSIONS,
  isScriptBlockHost,
  toRealName,
  toVirtualName,
  withScriptBlocks,
} from "./scriptBlocks";

const JAVASCRIPT_FILE = /\.[cm]?jsx?$/i;
import { nodePlatform } from "./nodePlatform";

type ProgramContext = {
  program: ts.Program;
  checker: ts.TypeChecker;
  configDir: string;
};

type SourceFileContext = {
  sourceFile: ts.SourceFile;
  checker: ts.TypeChecker;
};

type DeclarationInfo = {
  name: string;
  kind: DeprecatedItemKind;
};

type DeprecationInfo = {
  reason?: string;
  schedule?: DeprecationSchedule;
};

export class Scanner {
  private readonly ignoreManager: IgnoreChecker;
  private readonly config: DeprecatedTrackerConfig;
  private readonly tagsManager?: CustomTagSource;
  /**
   * The machine underneath. Defaults to the real filesystem, which is what the
   * extension and the CLI want; a browser passes a platform over a file map it
   * fetched, and nothing else about a scan changes.
   */
  private readonly platform: ScannerPlatform;

  private readonly trustedExternalPackages: Set<string>;
  /**
   * How many deprecated usages each suppressed package swallowed on this scan.
   * A filter that can remove findings has to be able to say what it removed —
   * a clean report is otherwise indistinguishable from a suppressed one.
   */
  private readonly suppressedCounts = new Map<string, number>();
  private readonly programFileKeys = new Set<string>();
  private readonly skippedJavaScriptKeys = new Set<string>();
  private synthesizedConfigUsed = false;
  private scanRoots: string[] = [];
  /**
   * One call site is visited more than once — as the call expression and again
   * as the identifier inside it — and the reported path dedupes those through
   * `usageKeys`. The suppressed path has to dedupe the same way or it counts a
   * single hidden usage twice.
   */
  private readonly suppressedUsageKeys = new Set<string>();
  private enabledCustomTags = new Map<string, string>();
  private readonly deprecationInfoCache = new Map<
    ts.Node,
    DeprecationInfo | null
  >();
  // Bounded by MAX_CACHED_PROGRAMS, trimmed between scans (see beginScan).
  // Invalidation is mtime-based over config + root files, so edits to
  // node_modules typings alone do not invalidate until a project file changes.
  private readonly programCache = new Map<
    string,
    { program: ts.Program; fileMtimes: Map<string, number> }
  >();

  constructor(
    ignoreManager: IgnoreChecker,
    tagsManager?: CustomTagSource,
    config?: DeprecatedTrackerConfig,
    platform: ScannerPlatform = nodePlatform,
  ) {
    this.ignoreManager = ignoreManager;
    this.tagsManager = tagsManager;
    this.config = config || DEFAULT_CONFIG;
    this.platform = platform;

    this.trustedExternalPackages = new Set(this.config.trustedPackages || []);
  }

  public async scanProject(
    rootPath: string,
    onFileScanning?: (filePath: string, current: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<DeprecatedItem[]> {
    this.beginScan([rootPath]);
    const programContexts = this.collectProgramContexts(
      rootPath,
      signal,
    );
    const projectFiles = this.getScannableSourceFiles(programContexts);
    return this.scanSourceFiles(
      projectFiles,
      onFileScanning,
      signal,
    );
  }

  /**
   * Scans every workspace folder as a single pass: programs from all folders
   * are collected first, then deduplicated and scanned together, so a file
   * reachable from two overlapping roots is reported once and progress counts
   * run monotonically across the whole workspace.
   *
   * In multi-root workspaces, folders that fail to contribute (typically: no
   * ts/jsconfig) are skipped; cancellation and single-root failures always
   * surface.
   */
  public async scanWorkspace(
    rootPaths: readonly string[],
    onFileScanning?: (filePath: string, current: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<DeprecatedItem[]> {
    this.beginScan(rootPaths);
    const programContexts: ProgramContext[] = [];

    for (const rootPath of rootPaths) {
      try {
        programContexts.push(
          ...this.collectProgramContexts(rootPath, signal),
        );
      } catch (error) {
        const cancelled =
          error instanceof Error &&
          error.message === ERROR_MESSAGES.SCAN_CANCELLED;
        if (rootPaths.length === 1 || cancelled) {
          throw error;
        }
      }
    }

    const workspaceFiles = this.getScannableSourceFiles(programContexts);
    return this.scanSourceFiles(
      workspaceFiles,
      onFileScanning,
      signal,
    );
  }

  private collectProgramContexts(
    rootPath: string,
    signal?: AbortSignal,
  ): ProgramContext[] {
    const configPaths = findAllConfigFiles(rootPath, this.platform);

    if (signal?.aborted) {
      throw new Error(ERROR_MESSAGES.SCAN_CANCELLED);
    }

    return this.contextsFor(configPaths, rootPath, signal);
  }

  private contextsFor(
    configPaths: string[],
    rootPath: string,
    signal?: AbortSignal,
  ): ProgramContext[] {
    if (configPaths.length > 0) {
      return this.createProgramContexts(configPaths, signal);
    }
    const packageJsonPath = path.join(path.normalize(rootPath), "package.json");
    if (this.platform.readFile(packageJsonPath) === undefined) {
      throw new Error(ERROR_MESSAGES.NO_TSCONFIG);
    }
    this.synthesizedConfigUsed = true;
    const parsedConfig = ts.parseJsonConfigFileContent(
      {
        compilerOptions: {
          allowJs: true,
          checkJs: false,
          noEmit: true,
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "es2022",
        },
        include: ["**/*"],
        exclude: SKIPPED_DIRECTORIES.flatMap((name) => [name, `**/${name}`]),
      },
      this.platform.parseConfigHost,
      path.dirname(packageJsonPath),
      undefined,
      undefined,
      undefined,
      this.extraFileExtensions(),
    );
    return [
      this.getOrCreateProgramContext(
        this.getPathKey(packageJsonPath),
        packageJsonPath,
        parsedConfig,
        [],
      ),
    ];
  }

  public async scanSpecificFiles(
    rootPath: string,
    filePaths: string[],
    onProgress?: (current: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<DeprecatedItem[]> {
    return this.scanWorkspaceFiles(
      [rootPath],
      filePaths,
      onProgress,
      signal,
    );
  }

  /**
   * Rescans a known set of files across every workspace folder. Each folder
   * contributes only the configs that actually own one of the target files, so
   * a multi-root refresh keeps results from every root instead of silently
   * dropping the ones outside the first folder.
   */
  public async scanWorkspaceFiles(
    rootPaths: readonly string[],
    filePaths: string[],
    onProgress?: (current: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<DeprecatedItem[]> {
    this.beginScan(rootPaths);
    if (!filePaths || filePaths.length === 0) {
      return [];
    }

    const discoveredConfigPaths: string[] = [];
    for (const rootPath of rootPaths) {
      discoveredConfigPaths.push(
        ...findAllConfigFiles(rootPath, this.platform),
      );
    }

    const relevantConfigPaths = discoveredConfigPaths.filter((configPath) =>
      filePaths.some((filePath) =>
        PathUtils.isWithin(path.dirname(configPath), filePath),
      ),
    );
    // The fall back to every discovered config is a last resort for when no
    // config claims a target file. It must be decided across the whole
    // workspace: doing it per folder would build every program in roots that
    // hold none of the requested files.
    const programContexts =
      rootPaths.length === 1
        ? this.contextsFor(
            relevantConfigPaths.length > 0
              ? relevantConfigPaths
              : discoveredConfigPaths,
            rootPaths[0],
            signal,
          )
        : this.createProgramContexts(
            relevantConfigPaths.length > 0
              ? relevantConfigPaths
              : discoveredConfigPaths,
            signal,
          );

    const filePathSet = new Set(
      filePaths.map((filePath) => this.getPathKey(filePath)),
    );
    const specificSourceFiles = this.getScannableSourceFiles(
      programContexts,
    ).filter(({ sourceFile }) =>
      filePathSet.has(this.getPathKey(toRealName(sourceFile.fileName))),
    );

    return this.scanSourceFiles(
      specificSourceFiles,
      onProgress
        ? (_filePath, current, total) => onProgress(current, total)
        : undefined,
      signal,
    );
  }

  public async scanFolder(
    rootPath: string,
    targetFolderPath: string,
    onFileScanning?: (filePath: string, current: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<DeprecatedItem[]> {
    this.beginScan([rootPath]);
    const normalizedTargetFolder = path.normalize(targetFolderPath);
    const workspacePath = rootPath;

    if (!PathUtils.isWithin(workspacePath, normalizedTargetFolder)) {
      throw new Error("Target folder must be within workspace");
    }

    if (!this.platform.directoryExists(normalizedTargetFolder)) {
      throw new Error(`Folder does not exist: ${targetFolderPath}`);
    }

    const folderConfigPaths = findAllConfigFiles(normalizedTargetFolder, this.platform);
    const ancestorConfigPaths = findAllConfigFiles(rootPath, this.platform).filter(
      (configPath) =>
        PathUtils.isWithin(path.dirname(configPath), normalizedTargetFolder) &&
        !folderConfigPaths.includes(configPath),
    );
    const configPaths =
      folderConfigPaths.length + ancestorConfigPaths.length > 0
        ? [...folderConfigPaths, ...ancestorConfigPaths]
        : findAllConfigFiles(rootPath, this.platform);

    if (signal?.aborted) {
      throw new Error(ERROR_MESSAGES.SCAN_CANCELLED);
    }

    const programContexts = this.contextsFor(configPaths, rootPath, signal);
    const projectFiles = this.getScannableSourceFiles(programContexts).filter(
      ({ sourceFile }) =>
        PathUtils.isWithin(
          normalizedTargetFolder,
          toRealName(sourceFile.fileName),
        ),
    );

    return this.scanSourceFiles(
      projectFiles,
      onFileScanning,
      signal,
    );
  }

  /**
   * Shared core of all scan entry points: walks each source file's AST and
   * collects deprecated declarations and usages.
   */
  private async scanSourceFiles(
    files: SourceFileContext[],
    onFileScanning?: (filePath: string, current: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<DeprecatedItem[]> {
    this.deprecationInfoCache.clear();
    const deprecatedItems: DeprecatedItem[] = [];
    const usageKeys = new Set<string>();
    const totalFiles = files.length;
    let currentFileIndex = 0;

    for (const { sourceFile, checker } of files) {
      // Yield so the extension host stays responsive and cancellation
      // requests can be delivered mid-scan.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (signal?.aborted) {
        throw new Error(ERROR_MESSAGES.SCAN_CANCELLED);
      }

      const filePath = path.normalize(toRealName(sourceFile.fileName));
      const fileName = path.basename(filePath);

      currentFileIndex++;
      if (onFileScanning) {
        onFileScanning(filePath, currentFileIndex, totalFiles);
      }

      ts.forEachChild(sourceFile, (node) => {
        this.collectBothDeclarationsAndUsages(
          node,
          sourceFile,
          filePath,
          fileName,
          deprecatedItems,
          checker,
          usageKeys,
        );
      });
    }

    return deprecatedItems;
  }

  private getSymbolDeclarations(
    node: ts.Node,
    checker: ts.TypeChecker,
  ): readonly ts.Declaration[] | undefined {
    const symbol =
      ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
    if (!symbol) {
      return undefined;
    }

    const resolvedSymbol =
      symbol.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(symbol)
        : symbol;
    return resolvedSymbol.getDeclarations();
  }

  private getDeclarationInfo(node: ts.Node): DeclarationInfo | null {
    let kind: DeprecatedItemKind;
    let nameNode: ts.Node | undefined;

    if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) {
      kind = "method";
      nameNode = node.name;
    } else if (ts.isConstructorDeclaration(node)) {
      return { name: "constructor", kind: "method" };
    } else if (
      ts.isCallSignatureDeclaration(node) ||
      ts.isConstructSignatureDeclaration(node)
    ) {
      return {
        name: ts.isCallSignatureDeclaration(node) ? "call" : "new",
        kind: "method",
      };
    } else if (ts.isIndexSignatureDeclaration(node)) {
      return { name: "[index]", kind: "property" };
    } else if (
      ts.isPropertyDeclaration(node) ||
      ts.isPropertySignature(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isEnumMember(node)
    ) {
      kind = "property";
      nameNode = node.name;
    } else if (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) {
      kind =
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) ||
          ts.isFunctionExpression(node.initializer))
          ? "function"
          : "property";
      nameNode = node.name;
    } else if (ts.isParameter(node)) {
      kind = "property";
      nameNode = node.name;
    } else if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node)
    ) {
      kind = "function";
      nameNode = node.name;
    } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      kind = "class";
      nameNode = node.name;
    } else if (ts.isInterfaceDeclaration(node)) {
      kind = "interface";
      nameNode = node.name;
    } else if (ts.isTypeAliasDeclaration(node)) {
      kind = "interface";
      nameNode = node.name;
    } else if (ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) {
      kind = "class";
      nameNode = node.name;
    } else {
      return null;
    }

    const name =
      this.getNameText(nameNode) ??
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
        ? "default"
        : null);
    return name ? { name, kind } : null;
  }

  private getNameText(node: ts.Node | undefined): string | null {
    if (!node) return null;
    if (
      ts.isIdentifier(node) ||
      ts.isPrivateIdentifier(node) ||
      ts.isStringLiteralLike(node) ||
      ts.isNumericLiteral(node)
    ) {
      return node.text;
    }
    if (
      ts.isComputedPropertyName(node) &&
      (ts.isStringLiteralLike(node.expression) ||
        ts.isNumericLiteral(node.expression))
    ) {
      return node.expression.text;
    }
    return null;
  }

  private getPackageNameFromPath(filePath: string): string {
    const normalizedPath = filePath.replace(/\\/g, "/");

    const lastNodeModulesIndex = normalizedPath.lastIndexOf("node_modules/");
    if (lastNodeModulesIndex === -1) {
      return "";
    }

    const afterNodeModules = normalizedPath.substring(
      lastNodeModulesIndex + "node_modules/".length,
    );

    if (afterNodeModules.startsWith("@")) {
      const parts = afterNodeModules.split("/");
      if (parts.length >= 2 && parts[0] && parts[1]) {
        return `${parts[0]}/${parts[1]}`;
      }
      return "";
    }

    const parts = afterNodeModules.split("/");
    return parts[0] || "";
  }

  private shouldIncludeFile(filePath: string): boolean {
    const root = this.scanRoots
      .filter((candidate) => PathUtils.isWithin(candidate, filePath))
      .sort((left, right) => right.length - left.length)[0];
    const relativePath = root ? path.relative(root, filePath) : undefined;
    if (this.config.excludePatterns && this.config.excludePatterns.length > 0) {
      if (
        matchesPattern(filePath, this.config.excludePatterns, relativePath)
      ) {
        return false;
      }
    }

    if (this.config.includePatterns && this.config.includePatterns.length > 0) {
      return matchesPattern(
        filePath,
        this.config.includePatterns,
        relativePath,
      );
    }

    return true;
  }

  /** Entry point for every scan: refreshes tag state and bounds the cache. */
  private beginScan(rootPaths: readonly string[]): void {
    this.scanRoots = rootPaths.map((rootPath) => path.resolve(rootPath));
    this.refreshCustomTagCache();
    this.trimProgramCache();
    this.suppressedCounts.clear();
    this.suppressedUsageKeys.clear();
    this.programFileKeys.clear();
    this.skippedJavaScriptKeys.clear();
    this.synthesizedConfigUsed = false;
  }

  /**
   * What the suppressed-package list hid on the last scan, by package. Empty
   * when nothing was hidden, which is the only case where silence is honest.
   *
   * A call site counts only when it produced no finding of its own and no other
   * rule removed it, so the disclosure never claims credit for something the
   * report still shows or that `ignoreMethods` took out.
   */
  public getSuppressedCounts(): Map<string, number> {
    return new Map(this.suppressedCounts);
  }

  public usedSynthesizedConfig(): boolean {
    return this.synthesizedConfigUsed;
  }

  public getSkippedJavaScriptCount(): number {
    return [...this.skippedJavaScriptKeys].filter(
      (key) => !this.programFileKeys.has(key),
    ).length;
  }

  // ponytail: soft cap, trimmed only between scans. A single scan that
  // discovers more configs than the cap keeps them all — bounding peak memory
  // *within* one scan would mean not holding every program at once, which is an
  // architecture change. This bounds session-long retention, the actual leak.
  private trimProgramCache(): void {
    // Iterating the keys avoids a `keys().next().value` undefined check that
    // could never fire. Deleting a visited key mid-iteration is well defined.
    for (const configKey of this.programCache.keys()) {
      if (this.programCache.size <= MAX_CACHED_PROGRAMS) {
        return;
      }
      this.programCache.delete(configKey);
    }
  }

  private refreshCustomTagCache(): void {
    if (!this.tagsManager) {
      this.enabledCustomTags.clear();
      return;
    }
    this.enabledCustomTags = new Map(
      this.tagsManager
        .getEnabledTags()
        .map((tag) => [this.normalizeCustomTag(tag.tag), tag.description]),
    );
  }

  private getTagName(tag: ts.JSDocTag): string {
    if (ts.isIdentifier(tag.tagName)) {
      return tag.tagName.text.toLowerCase();
    }
    const text = (
      tag.tagName as ts.Identifier & { escapedText?: string }
    ).escapedText?.toString();
    return text ? text.toLowerCase() : "";
  }

  private normalizeCustomTag(tag: string): string {
    const normalized = tag.startsWith("@") ? tag.slice(1) : tag;
    return normalized.trim().toLowerCase();
  }

  private getCachedDeprecationInfo(
    declaration: ts.Declaration,
  ): DeprecationInfo | null {
    const cached = this.deprecationInfoCache.get(declaration);
    if (cached !== undefined) {
      return cached;
    }
    const info = this.getDeprecationInfo(declaration);
    this.deprecationInfoCache.set(declaration, info);
    return info;
  }

  private getDeprecationInfo(node: ts.Node): DeprecationInfo | null {
    for (const markerNode of this.getDeprecationMarkerNodes(node)) {
      const jsDocTags = ts.getJSDocTags(markerNode);
      const deprecationTags = jsDocTags.filter((tag) => {
        const tagName = this.getTagName(tag);
        return tagName === "deprecated" || this.enabledCustomTags.has(tagName);
      });

      if (deprecationTags.length > 0) {
        for (const tag of deprecationTags) {
          const comment = ts.getTextOfJSDocComment(tag.comment)?.trim();
          if (comment) return this.toDeprecationInfo(comment);
        }

        const customTag = deprecationTags.find((tag) =>
          this.enabledCustomTags.has(this.getTagName(tag)),
        );
        return this.toDeprecationInfo(
          customTag
            ? this.enabledCustomTags.get(this.getTagName(customTag)) ||
                undefined
            : undefined,
        );
      }

      if (!ts.canHaveDecorators(markerNode)) continue;
      for (const decorator of ts.getDecorators(markerNode) || []) {
        const expression = ts.isCallExpression(decorator.expression)
          ? decorator.expression.expression
          : decorator.expression;
        const decoratorName = this.getDecoratorName(expression);
        if (
          decoratorName !== "deprecated" &&
          !this.enabledCustomTags.has(decoratorName)
        ) {
          continue;
        }

        const argument = ts.isCallExpression(decorator.expression)
          ? decorator.expression.arguments[0]
          : undefined;
        const reason =
          argument && ts.isStringLiteralLike(argument)
            ? argument.text
            : this.enabledCustomTags.get(decoratorName) || undefined;
        return this.toDeprecationInfo(reason);
      }
    }

    return null;
  }

  private toDeprecationInfo(reason?: string): DeprecationInfo {
    const schedule = parseDeprecationSchedule(reason);
    return schedule ? { reason, schedule } : { reason };
  }

  private getDeprecationMarkerNodes(node: ts.Node): ts.Node[] {
    const nodes = [node];
    if (!ts.isVariableDeclaration(node) && !ts.isBindingElement(node)) {
      return nodes;
    }

    let parent: ts.Node | undefined = node.parent;
    while (parent && !ts.isSourceFile(parent)) {
      if (ts.isVariableStatement(parent)) {
        nodes.push(parent);
        break;
      }
      parent = parent.parent;
    }
    return nodes;
  }

  private getDecoratorName(expression: ts.LeftHandSideExpression): string {
    if (ts.isIdentifier(expression)) return expression.text.toLowerCase();
    if (ts.isPropertyAccessExpression(expression)) {
      return expression.name.text.toLowerCase();
    }
    if (
      ts.isElementAccessExpression(expression) &&
      ts.isStringLiteralLike(expression.argumentExpression)
    ) {
      return expression.argumentExpression.text.toLowerCase();
    }
    return "";
  }

  private isTrustedExternalPackage(packageName: string): boolean {
    const names = [packageName, this.getTypedPackageName(packageName)];
    return names.some(
      (name) =>
        this.trustedExternalPackages.has(name) ||
        [...this.trustedExternalPackages].some(
          (trusted) =>
            trusted.startsWith("@") &&
            !trusted.includes("/") &&
            name.startsWith(`${trusted}/`),
        ),
    );
  }

  private getTypedPackageName(packageName: string): string {
    const typed = packageName.replace(/^@types\//, "");
    return typed !== packageName && typed.includes("__")
      ? `@${typed.replace("__", "/")}`
      : typed;
  }

  private createProgramContexts(
    configPaths: string[],
    signal?: AbortSignal,
  ): ProgramContext[] {
    const contexts: ProgramContext[] = [];
    const visitedConfigs = new Set<string>();

    const visitConfig = (currentConfigPath: string): void => {
      if (signal?.aborted) {
        throw new Error(ERROR_MESSAGES.SCAN_CANCELLED);
      }
      const resolvedConfigPath = path.resolve(currentConfigPath);
      const configKey = this.getPathKey(resolvedConfigPath);
      if (visitedConfigs.has(configKey)) {
        return;
      }
      visitedConfigs.add(configKey);

      // TypeScript reports config errors against slash-normalized paths.
      const configFile = ts.readConfigFile(
        resolvedConfigPath.replace(/\\/g, "/"),
        (filePath) => this.platform.readFile(filePath),
      );
      if (configFile.error) {
        throw new Error(
          `Error reading config file: ${configFile.error.messageText}`,
        );
      }

      const jsonSourceFile = ts.readJsonConfigFile(
        resolvedConfigPath.replace(/\\/g, "/"),
        (filePath) => this.platform.readFile(filePath),
      );
      const parsedConfig = ts.parseJsonSourceFileConfigFileContent(
        jsonSourceFile,
        this.platform.parseConfigHost,
        path.dirname(resolvedConfigPath),
        undefined,
        resolvedConfigPath,
        undefined,
        this.extraFileExtensions(),
      );
      const context = this.getOrCreateProgramContext(
        configKey,
        resolvedConfigPath,
        parsedConfig,
        jsonSourceFile.extendedSourceFiles ?? [],
      );
      this.recordSkippedJavaScript(
        configFile.config,
        resolvedConfigPath,
        parsedConfig,
        context.program,
      );
      contexts.push(context);

      for (const reference of parsedConfig.projectReferences || []) {
        visitConfig(ts.resolveProjectReferencePath(reference));
      }
    };

    for (const configPath of configPaths) {
      visitConfig(configPath);
    }
    return contexts;
  }

  private recordSkippedJavaScript(
    rawConfig: { compilerOptions?: object },
    configPath: string,
    parsedConfig: ts.ParsedCommandLine,
    program: ts.Program,
  ): void {
    for (const sourceFile of program.getSourceFiles()) {
      this.programFileKeys.add(
        this.getPathKey(path.resolve(toRealName(sourceFile.fileName))),
      );
    }
    if (parsedConfig.options.allowJs) {
      return;
    }
    const widened = ts.parseJsonConfigFileContent(
      {
        ...rawConfig,
        compilerOptions: { ...rawConfig.compilerOptions, allowJs: true },
      },
      this.platform.parseConfigHost,
      path.dirname(configPath),
      undefined,
      configPath,
    );
    for (const fileName of widened.fileNames) {
      if (JAVASCRIPT_FILE.test(fileName)) {
        this.skippedJavaScriptKeys.add(this.getPathKey(path.resolve(fileName)));
      }
    }
  }

  /**
   * Reuses the previous ts.Program for a config when neither the config file
   * nor any of its root files changed on disk; otherwise rebuilds, seeding
   * TypeScript's structural reuse with the old program.
   */
  private getOrCreateProgramContext(
    configKey: string,
    configPath: string,
    parsedConfig: ts.ParsedCommandLine,
    extendedConfigPaths: readonly string[],
  ): ProgramContext {
    const configDir = path.dirname(configPath);
    const cached = this.programCache.get(configKey);
    const trackedFiles = [
      configPath,
      ...extendedConfigPaths,
      ...parsedConfig.fileNames,
    ];
    const fileMtimes = this.collectFileMtimes(
      cached
        ? [...trackedFiles, ...cached.fileMtimes.keys()]
        : trackedFiles,
    );

    if (cached && this.mtimesEqual(cached.fileMtimes, fileMtimes)) {
      // Re-insert so Map iteration order stays least-recently-used first,
      // which is the order trimProgramCache evicts in.
      this.programCache.delete(configKey);
      this.programCache.set(configKey, cached);
      return {
        program: cached.program,
        checker: cached.program.getTypeChecker(),
        configDir,
      };
    }

    const host = this.platform.createCompilerHost(parsedConfig.options);
    const program = ts.createProgram({
      rootNames: parsedConfig.fileNames.map(toVirtualName),
      options: parsedConfig.options,
      configFileParsingDiagnostics: parsedConfig.errors,
      oldProgram: cached?.program,
      host: parsedConfig.fileNames.some(isScriptBlockHost)
        ? withScriptBlocks(host, (filePath) => this.platform.readFile(filePath))
        : host,
    });
    const programFiles = program
      .getSourceFiles()
      .filter(
        (sourceFile) =>
          !sourceFile.hasNoDefaultLib &&
          !sourceFile.fileName.includes("node_modules"),
      )
      .map((sourceFile) => toRealName(sourceFile.fileName));
    this.programCache.set(configKey, {
      program,
      fileMtimes: this.collectFileMtimes([...trackedFiles, ...programFiles]),
    });
    return { program, checker: program.getTypeChecker(), configDir };
  }

  private extraFileExtensions(): readonly ts.FileExtensionInfo[] {
    return this.config.scanTemplates ? SCRIPT_BLOCK_EXTENSIONS : [];
  }

  private collectFileMtimes(fileNames: readonly string[]): Map<string, number> {
    const fileMtimes = new Map<string, number>();
    for (const filePath of fileNames) {
      fileMtimes.set(this.getPathKey(filePath), this.platform.modifiedMs(filePath));
    }
    return fileMtimes;
  }

  private mtimesEqual(
    previous: Map<string, number>,
    current: Map<string, number>,
  ): boolean {
    if (previous.size !== current.size) {
      return false;
    }
    for (const [key, mtime] of previous) {
      if (current.get(key) !== mtime) {
        return false;
      }
    }
    return true;
  }

  /**
   * Discovers every tsconfig.json / jsconfig.json under rootDir so a project
   * scan covers nested projects, not just the workspace root.
   */
  private getScannableSourceFiles(
    contexts: ProgramContext[],
  ): SourceFileContext[] {
    const sourceFiles: SourceFileContext[] = [];
    const seenFiles = new Set<string>();

    const nearestFirst = [...contexts].sort(
      (left, right) =>
        path.resolve(right.configDir).length -
        path.resolve(left.configDir).length,
    );
    for (const { program, checker } of nearestFirst) {
      for (const sourceFile of program.getSourceFiles()) {
        const filePath = path.normalize(toRealName(sourceFile.fileName));
        if (sourceFile.isDeclarationFile || filePath.includes("node_modules")) {
          continue;
        }
        const fileKey = this.getPathKey(filePath);
        if (
          seenFiles.has(fileKey) ||
          this.ignoreManager.isFileIgnored(filePath) ||
          !this.shouldIncludeFile(filePath)
        ) {
          continue;
        }

        seenFiles.add(fileKey);
        sourceFiles.push({ sourceFile, checker });
      }
    }

    return sourceFiles;
  }

  private getPathKey(filePath: string): string {
    return pathKey(path.resolve(filePath));
  }


  private collectBothDeclarationsAndUsages(
    node: ts.Node,
    sourceFile: ts.SourceFile,
    filePath: string,
    fileName: string,
    deprecatedItems: DeprecatedItem[],
    checker: ts.TypeChecker,
    usageKeys: Set<string>,
  ): void {
    // getScannableSourceFiles never yields node_modules or declaration
    // files, so every node here gets both checks.
    this.checkAndCollectDeclaration(
      node,
      sourceFile,
      filePath,
      fileName,
      deprecatedItems,
    );

    this.checkAndCollectUsage(
      node,
      sourceFile,
      filePath,
      fileName,
      deprecatedItems,
      checker,
      usageKeys,
    );

    ts.forEachChild(node, (child) => {
      this.collectBothDeclarationsAndUsages(
        child,
        sourceFile,
        filePath,
        fileName,
        deprecatedItems,
        checker,
        usageKeys,
      );
    });
  }

  private checkAndCollectDeclaration(
    node: ts.Node,
    sourceFile: ts.SourceFile,
    filePath: string,
    fileName: string,
    deprecatedItems: DeprecatedItem[],
  ): void {
    const declarationInfo = this.getDeclarationInfo(node);
    const deprecationInfo = declarationInfo
      ? this.getDeprecationInfo(node)
      : null;
    if (
      !declarationInfo ||
      !deprecationInfo ||
      this.ignoreManager.isMethodIgnored(filePath, declarationInfo.name)
    ) {
      return;
    }

    const { line, character } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(),
    );
    deprecatedItems.push({
      name: declarationInfo.name,
      fileName,
      filePath,
      line: line + 1,
      character: character + 1,
      kind: declarationInfo.kind,
      severity: this.config.severity || "warning",
      deprecationReason: deprecationInfo.reason,
      deprecationSchedule: deprecationInfo.schedule,
    });
  }

  private checkAndCollectUsage(
    node: ts.Node,
    sourceFile: ts.SourceFile,
    filePath: string,
    fileName: string,
    deprecatedItems: DeprecatedItem[],
    checker: ts.TypeChecker,
    usageKeys: Set<string>,
  ): void {
    const declarations = this.getReferencedDeclarations(node, checker);
    if (!declarations || declarations.length === 0) return;

    // Counted only if this usage produces no item at all: a symbol resolving to
    // both a suppressed package and a reported one was never hidden.
    const collectedBefore = deprecatedItems.length;
    let suppressedBy: string | undefined;
    // An ignore rule stops the loop before anything is collected, which looks
    // exactly like suppression from the outside. Saying the suppressed list hid
    // a finding that `ignoreMethods` removed would be a false disclosure — but
    // only when the ignore is what ended the search. Once a declaration has
    // been suppressed, the finding it would have produced is already gone, and
    // an ignore rule met further down the list did not take it.
    let stoppedByIgnoreRule = false;

    for (const declaration of declarations) {
      const declarationFilePath = path.normalize(
        toRealName(declaration.getSourceFile().fileName),
      );
      const declarationInfo = this.getDeclarationInfo(declaration);
      if (!declarationInfo) continue;

      const isExternalDeclaration =
        declarationFilePath.includes("node_modules") ||
        declaration.getSourceFile().hasNoDefaultLib;
      if (this.ignoreManager.isFileIgnored(declarationFilePath)) {
        continue;
      }

      // Deprecation is settled before suppression so the count means what it
      // says. Asking the other way round would tally every ordinary call into a
      // suppressed package as something hidden.
      const deprecationInfo = this.getCachedDeprecationInfo(declaration);
      if (!deprecationInfo) continue;

      // Ignore rules are consulted before suppression, not because the two
      // differ in outcome — neither collects anything — but because whichever
      // runs first is the one the disclosure will name. An ignored symbol
      // reported as hidden by suppressPackages sends someone to edit a setting
      // that was never involved.
      if (
        this.ignoreManager.isMethodIgnored(
          declarationFilePath,
          declarationInfo.name,
        )
      ) {
        stoppedByIgnoreRule = suppressedBy === undefined;
        break;
      }

      if (isExternalDeclaration) {
        const packageName = this.getPackageNameFromPath(declarationFilePath);
        if (this.isTrustedExternalPackage(packageName)) {
          suppressedBy = suppressedBy ?? packageName;
          continue;
        }
      }

      const usageNode = this.getUsageNode(node);
      const usageKey = [
        this.getPathKey(filePath),
        usageNode.getStart(),
        this.getPathKey(declarationFilePath),
        declaration.getStart(),
      ].join(":");
      if (usageKeys.has(usageKey)) break;
      usageKeys.add(usageKey);

      const { line, character } = sourceFile.getLineAndCharacterOfPosition(
        usageNode.getStart(),
      );
      const { character: endCharacter } =
        sourceFile.getLineAndCharacterOfPosition(usageNode.getEnd());
      const { line: declLine } = declaration
        .getSourceFile()
        .getLineAndCharacterOfPosition(declaration.getStart());

      deprecatedItems.push({
        name:
          ts.isElementAccessExpression(node) &&
          ts.isIdentifier(node.argumentExpression)
            ? declarationInfo.name
            : this.getUsageName(usageNode, declarationInfo.name),
        fileName,
        filePath,
        line: line + 1,
        character: character + 1,
        // getUsageNode always resolves to a single-line token (identifier,
        // property name, or literal), so this end column is on `line`.
        endCharacter: endCharacter + 1,
        kind: "usage",
        severity: this.config.severity || "warning",
        deprecatedDeclaration: {
          name: declarationInfo.name,
          filePath: declarationFilePath,
          fileName: path.basename(declarationFilePath),
          line: declLine + 1,
        },
        deprecationReason: deprecationInfo.reason,
        deprecationSchedule: deprecationInfo.schedule,
      });
      break;
    }

    if (
      suppressedBy &&
      !stoppedByIgnoreRule &&
      deprecatedItems.length === collectedBefore
    ) {
      const usageKey = `${this.getPathKey(filePath)}:${this.getUsageNode(
        node,
      ).getStart()}`;
      if (!this.suppressedUsageKeys.has(usageKey)) {
        this.suppressedUsageKeys.add(usageKey);
        this.suppressedCounts.set(
          suppressedBy,
          (this.suppressedCounts.get(suppressedBy) ?? 0) + 1,
        );
      }
    }
  }

  private getReferencedDeclarations(
    node: ts.Node,
    checker: ts.TypeChecker,
  ): ts.Declaration[] {
    if (
      !ts.isIdentifier(node) &&
      !ts.isBindingElement(node) &&
      !ts.isElementAccessExpression(node) &&
      !ts.isCallExpression(node) &&
      !ts.isNewExpression(node)
    ) {
      return [];
    }
    const declarations: ts.Declaration[] = [];
    const seen = new Set<string>();
    const add = (items: readonly ts.Declaration[] | undefined): void => {
      for (const declaration of items || []) {
        const key = `${this.getPathKey(
          declaration.getSourceFile().fileName,
        )}:${declaration.getStart()}`;
        if (!seen.has(key)) {
          seen.add(key);
          declarations.push(declaration);
        }
      }
    };

    if (ts.isIdentifier(node)) {
      const referenced = this.getSymbolDeclarations(node, checker);
      if (referenced?.some((declaration) => declaration === node.parent)) {
        return [];
      }
      add(this.overloadAware(node, this.withMatchingMeaning(node, referenced)));
    }

    if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      !node.dotDotDotToken
    ) {
      const propertyName = this.getNameText(node.propertyName || node.name);
      if (propertyName) {
        const containerType = checker.getTypeAtLocation(node.parent);
        add(
          this.deprecatedAsWhole(
            containerType.getProperty(propertyName)?.getDeclarations(),
          ),
        );
      }
    }

    if (ts.isElementAccessExpression(node)) {
      const type = checker.getTypeAtLocation(node.expression);
      const argumentType = checker.getTypeAtLocation(node.argumentExpression);
      const propertyName =
        (ts.isIdentifier(node.argumentExpression)
          ? null
          : this.getNameText(node.argumentExpression)) ??
        (argumentType.isStringLiteral() || argumentType.isNumberLiteral()
          ? String(argumentType.value)
          : null);
      const property = propertyName
        ? type.getProperty(propertyName)
        : undefined;
      if (property) {
        add(this.overloadAware(node, property.getDeclarations()));
      } else {
        const indexKind =
          argumentType.flags & ts.TypeFlags.NumberLike
            ? ts.IndexKind.Number
            : ts.IndexKind.String;
        const indexDeclaration = checker.getIndexInfoOfType(
          type,
          indexKind,
        )?.declaration;
        if (indexDeclaration) add([indexDeclaration]);
      }
    }

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const signatureDeclaration = checker
        .getResolvedSignature(node)
        ?.getDeclaration();
      if (signatureDeclaration) add([signatureDeclaration]);
    }

    for (let index = 0; index < declarations.length; index++) {
      const declaration = declarations[index];
      const declarationInfo = this.getDeclarationInfo(declaration);
      const container = declaration.parent;
      if (
        !declarationInfo ||
        declarationInfo.name === "constructor" ||
        (!ts.isClassDeclaration(container) &&
          !ts.isClassExpression(container) &&
          !ts.isInterfaceDeclaration(container))
      ) {
        continue;
      }

      for (const clause of container.heritageClauses || []) {
        for (const heritageType of clause.types) {
          const type = checker.getTypeAtLocation(heritageType);
          add(
            this.deprecatedAsWhole(
              type.getProperty(declarationInfo.name)?.getDeclarations(),
            ),
          );
        }
      }
    }

    return declarations;
  }

  private withMatchingMeaning(
    node: ts.Identifier,
    declarations: readonly ts.Declaration[] | undefined,
  ): readonly ts.Declaration[] | undefined {
    const isTypeOnly = (declaration: ts.Declaration): boolean =>
      ts.isInterfaceDeclaration(declaration) ||
      ts.isTypeAliasDeclaration(declaration);
    const isValueOnly = (declaration: ts.Declaration): boolean =>
      ts.isVariableDeclaration(declaration) ||
      ts.isFunctionDeclaration(declaration);
    if (
      !declarations?.some(isTypeOnly) ||
      declarations.every((declaration) => isTypeOnly(declaration))
    ) {
      return declarations;
    }
    if (ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent)) {
      return declarations.every((declaration) =>
        this.getCachedDeprecationInfo(declaration),
      )
        ? declarations
        : [];
    }
    const hasOtherMeaning = ts.isPartOfTypeNode(node)
      ? isValueOnly
      : isTypeOnly;
    return declarations.filter((declaration) => !hasOtherMeaning(declaration));
  }

  private overloadAware(
    node: ts.Identifier | ts.ElementAccessExpression,
    declarations: readonly ts.Declaration[] | undefined,
  ): readonly ts.Declaration[] | undefined {
    return this.getOverloads(declarations).length > 1 && this.isCallee(node)
      ? []
      : this.deprecatedAsWhole(declarations);
  }

  private deprecatedAsWhole(
    declarations: readonly ts.Declaration[] | undefined,
  ): readonly ts.Declaration[] | undefined {
    const overloads = this.getOverloads(declarations);
    return overloads.length < 2 ||
      overloads.every((overload) => this.getCachedDeprecationInfo(overload))
      ? declarations
      : declarations?.filter((declaration) => !overloads.includes(declaration));
  }

  private getOverloads(
    declarations: readonly ts.Declaration[] | undefined,
  ): readonly ts.Declaration[] {
    return (declarations ?? []).filter(
      (declaration) =>
        ts.isFunctionDeclaration(declaration) ||
        ts.isMethodDeclaration(declaration) ||
        ts.isMethodSignature(declaration),
    );
  }

  private isCallee(node: ts.Identifier | ts.ElementAccessExpression): boolean {
    const callee =
      ts.isPropertyAccessExpression(node.parent) && node.parent.name === node
        ? node.parent
        : node;
    return (
      (ts.isCallExpression(callee.parent) ||
        ts.isNewExpression(callee.parent)) &&
      callee.parent.expression === callee
    );
  }

  private getUsageNode(node: ts.Node): ts.Node {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      return this.getUsageNode(node.expression);
    }
    if (ts.isPropertyAccessExpression(node)) return node.name;
    if (ts.isElementAccessExpression(node)) return node.argumentExpression;
    if (ts.isBindingElement(node)) return node.propertyName || node.name;
    return node;
  }

  private getUsageName(node: ts.Node, fallback: string): string {
    return this.getNameText(node) || fallback;
  }
}
