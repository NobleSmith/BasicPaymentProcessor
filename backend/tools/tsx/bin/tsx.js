#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const ensureJsExtension = (specifier) => {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return specifier;
  }

  return path.extname(specifier) ? specifier : `${specifier}.js`;
};

const rewriteRelativeSpecifiers = (code) =>
  code
    .replace(/(from\s+['"])([^'"\n]+)(['"])/g, (fullMatch, prefix, specifier, suffix) =>
      `${prefix}${ensureJsExtension(specifier)}${suffix}`
    )
    .replace(/(import\s+['"])([^'"\n]+)(['"])/g, (fullMatch, prefix, specifier, suffix) =>
      `${prefix}${ensureJsExtension(specifier)}${suffix}`
    )
    .replace(
      /(import\(\s*['"])([^'"\n]+)(['"]\s*\))/g,
      (fullMatch, prefix, specifier, suffix) => `${prefix}${ensureJsExtension(specifier)}${suffix}`
    );

const [, , ...cliArgs] = process.argv;

if (cliArgs.length === 0) {
  console.error('Usage: tsx <entry-file> [args...]');
  process.exit(1);
}

const entryArg = cliArgs[0];
const entryFile = path.resolve(process.cwd(), entryArg);
const forwardedArgs = cliArgs.slice(1);

if (!fs.existsSync(entryFile)) {
  console.error(`tsx: unable to find entry file ${entryFile}`);
  process.exit(1);
}

const findConfig = (directory) =>
  ts.findConfigFile(directory, ts.sys.fileExists, 'tsconfig.json');

const configPath =
  findConfig(path.dirname(entryFile)) ?? findConfig(process.cwd());

let parsedConfig;
if (configPath) {
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(
      [configFile.error],
      {
        getCanonicalFileName: (fileName) => fileName,
        getCurrentDirectory: ts.sys.getCurrentDirectory,
        getNewLine: () => ts.sys.newLine
      }
    );
    console.error(formatted);
    process.exit(1);
  }

  parsedConfig = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    path.dirname(configPath),
    undefined,
    configPath
  );
} else {
  parsedConfig = {
    options: {
      module: ts.ModuleKind.ES2020,
      moduleResolution: ts.ModuleResolutionKind.Node,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      resolveJsonModule: true,
      skipLibCheck: true
    },
    fileNames: [entryFile]
  };
}

const tempOutDir = fs.mkdtempSync(path.join(process.cwd(), '.tsx-run-'));
const compilerOptions = {
  ...parsedConfig.options,
  outDir: tempOutDir,
  noEmitOnError: true,
  sourceMap: false,
  inlineSources: false,
  inlineSourceMap: false
};

const rootFileNames = Array.from(
  new Set([...parsedConfig.fileNames.map((file) => path.resolve(file)), entryFile])
);

const formatHost = {
  getCanonicalFileName: (fileName) => fileName,
  getCurrentDirectory: ts.sys.getCurrentDirectory,
  getNewLine: () => ts.sys.newLine
};

const compilerHost = ts.createCompilerHost(compilerOptions);
const originalWriteFile = compilerHost.writeFile.bind(compilerHost);
let entryOutputPath = null;
compilerHost.writeFile = (fileName, data, writeByteOrderMark, onError, sourceFiles) => {
  fs.mkdirSync(path.dirname(fileName), { recursive: true });
  const output = fileName.endsWith('.js') ? rewriteRelativeSpecifiers(data) : data;
  originalWriteFile(fileName, output, writeByteOrderMark, onError, sourceFiles);
  if (
    sourceFiles?.some(
      (source) => path.resolve(source.fileName) === entryFile && fileName.endsWith('.js')
    )
  ) {
    entryOutputPath = fileName;
  }
};

const program = ts.createProgram(rootFileNames, compilerOptions, compilerHost);
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length > 0) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, formatHost));
  process.exit(1);
}

const emitResult = program.emit();
if (emitResult.emitSkipped || !entryOutputPath) {
  if (emitResult.diagnostics.length > 0) {
    console.error(ts.formatDiagnosticsWithColorAndContext(emitResult.diagnostics, formatHost));
  }
  console.error('tsx: TypeScript compilation failed.');
  process.exit(1);
}

const cleanup = () => {
  try {
    fs.rmSync(tempOutDir, { recursive: true, force: true });
  } catch (error) {
    // ignore cleanup failures
  }
};

process.on('exit', cleanup);
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(143);
});

process.argv = [process.argv[0], entryFile, ...forwardedArgs];

const moduleUrl = pathToFileURL(entryOutputPath).href;
await import(moduleUrl);
