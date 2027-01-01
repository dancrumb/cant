#!/usr/bin/env node
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { checkProgram, compile, fileSystemHost, findManifest, formatDiagnostic, type Diagnostic } from '@dancrumb/cant-compiler';
import { loadDataStore, Panic, run, runTests, type ServeOptions, type TestResult } from '@dancrumb/cant-interpreter';
import { COMPILED_FORMAT, format, ParseError, type CompiledProgram, type SourceMap, type SymbolId } from '@dancrumb/cant-shared';
import { Command, InvalidArgumentError, Option } from 'commander';
import { openApi } from './openapi.ts';
import { SQL_DIALECTS, sqlSchema } from './sql.ts';

/**
 * The `cant` command. It checks, builds and formats programs with the compiler, and runs them
 * with the interpreter, which it brings together, so that the compiler and the interpreter
 * don't depend on each other (docs/adr/0002-share-language-code-in-cant-shared.md).
 */

/** This package's version, which every Cant package shares, since they are released together. */
const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** A path as people read it: relative to where the command was run, if that is shorter. */
const shown = (path: string): string => relative(process.cwd(), path) || path;

/** Print each problem, with the line of source it points to, and how many there are. */
const printProblems = (problems: Diagnostic[]): void => {
  for (const diagnostic of problems) {
    const file = diagnostic.file ?? '';
    const source = fileSystemHost.readFile(file) ?? '';
    console.error(`${formatDiagnostic(shown(file), source, diagnostic)}\n`);
  }
  if (problems.length > 0) {
    console.error(`${String(problems.length)} ${problems.length === 1 ? 'problem' : 'problems'} found.`);
  }
};

/** Whether an entry file couldn't be read, which exits with 2 rather than 1. */
const unreadable = (problems: Diagnostic[], entry: string): boolean =>
  problems.some((diagnostic) => diagnostic.code === 'module-not-found' && diagnostic.file === entry);

/**
 * Check each file as the entry module of a program, following its imports, and print every
 * problem found in any module it uses. Exit with 1 if there is a problem, or 2 if an entry file
 * can't be read.
 */
const checkFiles = (files: string[]): void => {
  const seen = new Set<string>();
  const problems: Diagnostic[] = [];
  let missing = false;

  for (const file of files) {
    const program = checkProgram(file, fileSystemHost);
    if (unreadable(program.diagnostics, program.entry)) {
      missing = true;
    }
    for (const diagnostic of program.diagnostics) {
      // A module imported by several entry files is only reported once.
      const key = `${diagnostic.file ?? ''}:${String(diagnostic.position.start.offset)}:${diagnostic.code}:${diagnostic.message}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      problems.push(diagnostic);
    }
  }

  printProblems(problems);
  process.exitCode = missing ? 2 : problems.length > 0 ? 1 : 0;
};

interface BuildOptions {
  output?: string;
  sourceMap: boolean;
}

/**
 * Compile a program and write the compiled program, and its source map beside it, as JSON
 * (docs/adr/0039-compiled-programs.md). If the program has problems, report them, write
 * nothing, and remove what an earlier build wrote, so what is on disk always matches the source.
 */
const build = (file: string, options: BuildOptions): void => {
  const entry = resolve(file);
  const root = dirname(findManifest(entry, fileSystemHost).manifest?.path ?? entry);
  const output = options.output === undefined ? join(root, `${basename(entry, '.cant')}.compiled.json`) : resolve(options.output);
  const map = `${output}.map`;

  const result = compile(entry, fileSystemHost);
  if ('diagnostics' in result) {
    rmSync(output, { force: true });
    rmSync(map, { force: true });
    printProblems(result.diagnostics);
    process.exitCode = unreadable(result.diagnostics, entry) ? 2 : 1;
    return;
  }

  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(result.program)}\n`);
  if (options.sourceMap) {
    writeFileSync(map, `${JSON.stringify(result.sourceMap)}\n`);
  } else {
    rmSync(map, { force: true });
  }
  console.log(`Wrote ${shown(output)}${options.sourceMap ? ` and ${shown(map)}` : ''}.`);
};

interface FormatOptions {
  write?: true;
  check?: true;
}

/**
 * Format each file (docs/adr/0041-formatting.md): print the formatted source, or with `--write`
 * rewrite the files that change, or with `--check` list the files that aren't formatted and
 * change nothing. A file with a syntax error is reported and left alone. Exit with 1 if a file
 * has a syntax error or, with `--check`, isn't formatted, or 2 if a file can't be read.
 */
const formatFiles = (files: string[], options: FormatOptions): void => {
  const problems: Diagnostic[] = [];
  const unformatted: string[] = [];
  let missing = false;

  for (const file of files) {
    const path = resolve(file);
    const source = fileSystemHost.readFile(path);
    if (source === undefined) {
      console.error(`${shown(path)}: error: can't read the file.`);
      missing = true;
      continue;
    }

    let formatted: string;
    try {
      formatted = format(source);
    } catch (caught) {
      if (!(caught instanceof ParseError)) {
        throw caught;
      }
      problems.push({ severity: 'error', code: 'syntax', message: caught.message, position: caught.location, file: path });
      continue;
    }

    if (options.check === true) {
      if (formatted !== source) {
        unformatted.push(path);
      }
    } else if (options.write === true) {
      if (formatted !== source) {
        writeFileSync(path, formatted);
        console.log(`Formatted ${shown(path)}.`);
      }
    } else {
      process.stdout.write(formatted);
    }
  }

  printProblems(problems);
  for (const path of unformatted) {
    console.error(`${shown(path)} isn't formatted.`);
  }
  if (unformatted.length > 0) {
    const one = unformatted.length === 1;
    console.error(
      `${String(unformatted.length)} ${one ? 'file needs' : 'files need'} formatting. Run \`cant fmt --write\` to format ${one ? 'it' : 'them'}.`,
    );
  }
  process.exitCode = missing ? 2 : problems.length > 0 || unformatted.length > 0 ? 1 : 0;
};

interface RunOptions {
  root?: string;
}

interface RunCommandOptions extends RunOptions {
  port?: number;
  host?: string;
}

/** A port written as text, or `undefined` if it isn't one. */
const portOf = (text: string): number | undefined => (/^\d{1,5}$/.test(text) && Number(text) <= 65_535 ? Number(text) : undefined);

const parsePort = (text: string): number => {
  const port = portOf(text);
  if (port === undefined) {
    throw new InvalidArgumentError('It must be a whole number from 0 to 65535.');
  }
  return port;
};

/**
 * Stop a server on `SIGINT` or `SIGTERM`, once it has answered the requests it has started, or
 * at once on a second signal (docs/adr/0053-http-requests.md#running-a-server).
 */
const stopOnSignals = (stopping: AbortController): void => {
  for (const [name, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.on(name, () => {
      if (stopping.signal.aborted) {
        process.exit(code);
      }
      stopping.abort();
    });
  }
};

/** Read a compiled program, and its source map beside it if there is one (docs/adr/0039-compiled-programs.md#on-the-command-line). */
const readCompiled = (path: string): { program: CompiledProgram; sourceMap?: SourceMap } | undefined => {
  const text = fileSystemHost.readFile(path);
  if (text === undefined) {
    return undefined;
  }
  const program = JSON.parse(text) as CompiledProgram;
  const map = fileSystemHost.readFile(`${path}.map`);
  return map === undefined ? { program } : { program, sourceMap: JSON.parse(map) as SourceMap };
};

/**
 * The program that a command was given: an entry module, which is compiled, or a compiled program,
 * whose root is the directory it is in. If there isn't one, say why, and set the exit code: 2 if
 * the file can't be read, or otherwise 1.
 */
const loadProgram = (path: string): { program: CompiledProgram; sourceMap?: SourceMap; root: string } | undefined => {
  if (path.endsWith('.json')) {
    const read = readCompiled(path);
    if (read === undefined) {
      console.error(`${shown(path)}: error: can't read the file.`);
      process.exitCode = 2;
      return undefined;
    }
    return { ...read, root: dirname(path) };
  }
  const result = compile(path, fileSystemHost);
  if ('diagnostics' in result) {
    printProblems(result.diagnostics);
    process.exitCode = unreadable(result.diagnostics, path) ? 2 : 1;
    return undefined;
  }
  return result;
};

/** Print a panic, with the line of source it happened on when the source map has it. */
const printPanic = (panic: Panic, program: CompiledProgram, sourceMap: SourceMap | undefined): void => {
  const { position } = panic;
  if (position === undefined) {
    console.error(`panic: ${panic.message}`);
    return;
  }
  // A source map from another build would show the wrong source, so it is only used for its own.
  const source = sourceMap?.build === program.build ? sourceMap.sources[position.module] : undefined;
  const diagnostic: Diagnostic = { severity: 'panic', code: 'panic', message: panic.message, position };
  console.error(formatDiagnostic(position.module, source ?? '', diagnostic));
};

/**
 * Run a program (docs/adr/0039-compiled-programs.md#on-the-command-line): compile an entry
 * module and run it, writing nothing, or run a compiled program, from the directory it is in or
 * `--root`. A program with an `HttpRequest` trigger then answers requests until it is stopped
 * (docs/adr/0053-http-requests.md#running-a-server). Exit with the code its `Start` triggers give (docs/adr/0048-exit-codes.md),
 * or 1 if the program has problems or panics, or 2 if the file can't be read.
 */
const runProgram = async (file: string, options: RunCommandOptions): Promise<void> => {
  const path = resolve(file);
  const compiled = loadProgram(path);
  if (compiled === undefined) {
    return;
  }

  const { program, sourceMap } = compiled;
  const root = options.root === undefined ? compiled.root : resolve(options.root);

  let port = options.port;
  const { PORT } = process.env;
  if (port === undefined && PORT !== undefined && PORT !== '' && program.triggers.some(({ source }) => source === 'HttpRequest')) {
    port = portOf(PORT);
    if (port === undefined) {
      console.error('error: The PORT environment variable must be a whole number from 0 to 65535.');
      process.exitCode = 1;
      return;
    }
  }
  const stopping = new AbortController();
  const serve: ServeOptions = {
    ...(port !== undefined && { port }),
    ...(options.host !== undefined && { host: options.host }),
    signal: stopping.signal,
    onListening: (url) => {
      stopOnSignals(stopping);
      // Not standard output, which is the program's own.
      console.error(`Listening on ${url}`);
    },
  };
  try {
    process.exitCode = await run(program, {
      root,
      ...(sourceMap !== undefined && { sourceMap }),
      serve,
      onFailedRequest: (panic) => {
        printPanic(panic, program, sourceMap);
      },
    });
  } catch (caught) {
    if (caught instanceof Panic) {
      printPanic(caught, program, sourceMap);
    } else {
      console.error(`error: ${caught instanceof Error ? caught.message : String(caught)}`);
    }
    process.exitCode = 1;
  }
};

interface GenerateOptions {
  output?: string;
}

/**
 * Generate something from a program, and write it to a file, or to standard output
 * (docs/adr/0057-openapi-documents.md#other-generators). Anything else goes to standard error. If
 * it can't be generated, say why, write nothing, and exit with 1, or 2 if the program can't be read.
 * `from` throws an `AggregateError` if there is more than one reason.
 */
const generate = async (file: string, { output }: GenerateOptions, from: (program: CompiledProgram, root: string) => string | Promise<string>): Promise<void> => {
  const path = resolve(file);
  let text: string;
  try {
    const loaded = loadProgram(path);
    if (loaded === undefined) {
      return;
    }
    // Its type says that it is this version's, but it can be from any.
    const format: unknown = loaded.program.format;
    if (format !== COMPILED_FORMAT) {
      throw new Error(`this isn't a compiled program in format ${String(COMPILED_FORMAT)}. Build it again with this version of Cant.`);
    }
    text = await from(loaded.program, loaded.root);
  } catch (caught) {
    for (const problem of caught instanceof AggregateError ? (caught.errors as unknown[]) : [caught]) {
      console.error(`${shown(path)}: error: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
    process.exitCode = 1;
    return;
  }
  if (output === undefined) {
    process.stdout.write(text);
    return;
  }
  const target = resolve(output);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  console.error(`Wrote ${shown(target)}.`);
};

interface OpenApiOptions extends GenerateOptions {
  title?: string;
  apiVersion?: string;
}

/** Generate an OpenAPI document that describes a program's `HttpRequest` triggers (docs/adr/0057-openapi-documents.md). */
const generateOpenApi = async (file: string, options: OpenApiOptions): Promise<void> => {
  await generate(file, options, (program) => {
    if (!program.triggers.some(({ source }) => source === 'HttpRequest')) {
      throw new Error('this program has no HttpRequest triggers, so there is no API to describe.');
    }
    return openApi(program, {
      ...(options.title !== undefined && { title: options.title }),
      ...(options.apiVersion !== undefined && { version: options.apiVersion }),
    });
  });
};

interface SqlOptions extends GenerateOptions, RunOptions {
  store?: string;
}

/**
 * The data store to generate a schema for, and the dialect that its implementation says it uses
 * (docs/adr/0058-sql-schemas.md#choosing-a-store): the one that is named, or the only one that
 * uses SQL. Implementations are loaded, but not initialized.
 */
const chooseStore = async (program: CompiledProgram, root: string, named: string | undefined): Promise<{ symbol: SymbolId; dialect: string }> => {
  const stores = Object.entries(program.dataStores);
  if (stores.length === 0) {
    throw new Error('this program stores no entities, so there are no tables to create.');
  }
  // A name that several have is listed with their modules, which tell them apart.
  const label = ([symbol, { name }]: (typeof stores)[number]): string => (stores.filter(([, other]) => other.name === name).length > 1 ? symbol : name);
  const list = (some: typeof stores): string => some.map(label).join(', ');
  const candidates = named === undefined ? stores : stores.filter(([symbol, { name }]) => symbol === named || name === named);
  if (candidates.length === 0) {
    throw new Error(`no entity is stored in a data store called ${String(named)}. Those that hold entities are: ${list(stores)}.`);
  }
  if (named !== undefined && candidates.length > 1) {
    throw new Error(`several data stores are called ${named}. Choose one with --store: ${list(candidates)}.`);
  }

  const loaded = await Promise.all(candidates.map(async (entry) => ({ entry, implementation: await loadDataStore(entry[1], root) })));
  const problems = loaded.flatMap(({ entry, implementation }) =>
    typeof implementation === 'string' ? [new Error(`the data store ${label(entry)} can't be used: ${implementation}`)] : [],
  );
  if (problems.length > 0) {
    throw new AggregateError(problems);
  }
  const usingSql = loaded.flatMap(({ entry, implementation }) =>
    typeof implementation === 'string' || implementation.dialect === 'none' ? [] : [{ entry, dialect: implementation.dialect }],
  );
  const [only] = usingSql;
  if (only === undefined) {
    throw new Error(named === undefined ? "none of this program's data stores use SQL." : `the data store ${named} doesn't use SQL.`);
  }
  if (usingSql.length > 1) {
    throw new Error(`this program has several data stores that use SQL. Choose one with --store: ${list(usingSql.map(({ entry }) => entry))}.`);
  }
  if (!SQL_DIALECTS.includes(only.dialect)) {
    throw new Error(`the data store ${label(only.entry)} uses the dialect ${only.dialect}, but a schema can only be generated for ${SQL_DIALECTS.join(' or ')}.`);
  }
  return { symbol: only.entry[0], dialect: only.dialect };
};

/** Generate the SQL that creates the tables for a data store's entities (docs/adr/0058-sql-schemas.md). */
const generateSql = async (file: string, options: SqlOptions): Promise<void> => {
  await generate(file, options, async (program, root) => {
    const { symbol, dialect } = await chooseStore(program, options.root === undefined ? root : resolve(options.root), options.store);
    return sqlSchema(program, symbol, dialect);
  });
};

interface TestCommandOptions extends RunOptions {
  name?: string;
}

/** Every `*.test.cant` file under a directory, apart from those in `node_modules` and hidden directories. */
const testFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' || entry.name.startsWith('.') ? [] : testFiles(path);
    }
    return entry.name.endsWith('.test.cant') ? [path] : [];
  });

/** Colour text in the terminal, unless the report goes elsewhere or `NO_COLOR` is set. */
const coloured = (code: number, text: string): string =>
  process.stdout.isTTY && process.env.NO_COLOR === undefined ? `\u001B[${String(code)}m${text}\u001B[39m` : text;

const indented = (text: string, by: number): string =>
  text
    .split('\n')
    .map((line) => (line === '' ? line : `${' '.repeat(by)}${line}`))
    .join('\n');

/** Print a test case's result: that it passed, or why it failed, where, and what it wrote (docs/adr/0052-running-tests.md#the-report). */
const printResult = ({ name, failure, output }: TestResult, program: CompiledProgram, sourceMap: SourceMap | undefined): void => {
  if (failure === undefined) {
    console.log(`  ${coloured(32, '✓')} ${name}`);
    return;
  }
  console.log(`  ${coloured(31, '✗')} ${name}`);
  const { reason, message, position } = failure;
  const severity = reason === 'assertion' ? 'assertion failed' : reason === 'panic' ? 'panic' : 'error';
  const source = sourceMap?.build === program.build ? sourceMap.sources[position.module] : undefined;
  console.log(indented(formatDiagnostic(position.module, source ?? '', { severity, code: reason, message, position }), 6));
  if (output !== '') {
    console.log(`      output:\n${indented(output.replace(/\n$/, ''), 8)}`);
  }
};

/**
 * Run the test cases of each program (docs/adr/0052-running-tests.md): of each file, and of every
 * `*.test.cant` file under each directory, or under the current one if there are no paths. Exit
 * with 0 if there were some and they all passed, 2 if a path can't be read, or otherwise 1.
 */
const testPrograms = async (paths: string[], options: TestCommandOptions): Promise<void> => {
  const files = new Set<string>();
  const missing: string[] = [];
  const unreadablePath = (path: string): void => {
    console.error(`${shown(path)}: error: can't read ${path.endsWith('.cant') || path.endsWith('.json') ? 'the file' : 'it'}.`);
    missing.push(path);
  };
  for (const given of paths.length === 0 ? ['.'] : paths) {
    const path = resolve(given);
    try {
      for (const file of statSync(path).isDirectory() ? testFiles(path) : [path]) {
        files.add(file);
      }
    } catch {
      unreadablePath(path);
    }
  }

  // Every program is compiled first, so that its problems aren't lost among the results.
  const programs: { file: string; program: CompiledProgram; sourceMap?: SourceMap }[] = [];
  const problems = new Map<string, Diagnostic>();
  let broken = 0;
  for (const file of [...files].sort()) {
    if (file.endsWith('.json')) {
      try {
        const read = readCompiled(file);
        if (read === undefined) {
          unreadablePath(file);
        } else {
          programs.push({ file, ...read });
        }
      } catch (caught) {
        console.error(`${shown(file)}: error: ${caught instanceof Error ? caught.message : String(caught)}`);
        broken += 1;
      }
      continue;
    }
    const result = compile(file, fileSystemHost);
    if ('program' in result) {
      programs.push({ file, program: result.program, sourceMap: result.sourceMap });
    } else if (unreadable(result.diagnostics, file)) {
      unreadablePath(file);
    } else {
      broken += 1;
      for (const diagnostic of result.diagnostics) {
        // A module that several programs import is only reported once.
        problems.set(`${diagnostic.file ?? ''}:${String(diagnostic.position.start.offset)}:${diagnostic.code}:${diagnostic.message}`, diagnostic);
      }
    }
  }
  printProblems([...problems.values()]);

  let passed = 0;
  let failed = 0;
  for (const { file, program, sourceMap } of programs) {
    let first = true;
    try {
      for await (const result of runTests(program, options.name === undefined ? {} : { name: options.name })) {
        if (first) {
          console.log(shown(file));
          first = false;
        }
        printResult(result, program, sourceMap);
        if (result.failure === undefined) {
          passed += 1;
        } else {
          failed += 1;
        }
      }
    } catch (caught) {
      // A compiled program in a format this version can't run.
      console.error(`${shown(file)}: error: ${caught instanceof Error ? caught.message : String(caught)}`);
      broken += 1;
    }
  }

  const ran = passed + failed > 0;
  if (ran) {
    const unrun = broken === 0 ? '' : `, ${String(broken)} ${broken === 1 ? 'file' : 'files'} not run`;
    console.log(`\n${String(passed)} passed, ${String(failed)} failed${unrun}`);
  } else if (missing.length === 0 && broken === 0) {
    console.error(options.name === undefined ? 'No test cases found.' : `No test case has "${options.name}" in its name.`);
  }
  process.exitCode = missing.length > 0 ? 2 : ran && failed === 0 && broken === 0 ? 0 : 1;
};

const program = new Command().name('cant').description('Check, build, format, run and test Cant programs');

program
  .command('check')
  .description('Check Cant programs: parse each file and the modules it imports, and report every problem the compiler finds')
  .argument('<files...>', 'the entry .cant file of each program to check')
  .action(checkFiles);

program
  .command('build')
  .description('Compile a Cant program, and write the compiled program and its source map, which the interpreter runs')
  .argument('<file>', "the program's entry .cant file")
  .option('-o, --output <file>', "where to write the compiled program (default: <entry>.compiled.json in the program's root)")
  .option('--no-source-map', "don't write a source map, so the interpreter reports positions without source")
  .action(build);

program
  .command('fmt')
  .description('Format Cant files, and print the result')
  .argument('<files...>', 'the .cant files to format')
  .addOption(new Option('-w, --write', 'rewrite the files in place instead of printing them'))
  .addOption(
    new Option('--check', "list the files that aren't formatted, and exit with 1 if there are any, without changing them").conflicts('write'),
  )
  .action(formatFiles);

program
  .command('run')
  .description("Run a Cant program: compile an entry .cant file and run it, or run a compiled program from `cant build`")
  .argument('<file>', "the program's entry .cant file, or a compiled program's .json file")
  .option('--root <directory>', "the program's root, which native modules are loaded from (default: the compiled program's directory)")
  .option('--port <number>', 'the port to listen on, if the program answers HTTP requests (default: the PORT environment variable, or 3000)', parsePort)
  .option('--host <address>', 'the address to listen on, if the program answers HTTP requests (default: 127.0.0.1)')
  .action(runProgram);

program
  .command('test')
  .description('Run the test cases of Cant programs, and report which passed')
  .argument('[paths...]', 'entry .cant files, compiled programs, or directories to find *.test.cant files in (default: the current directory)')
  .option('--name <text>', 'run only the test cases whose name contains this')
  .option('--root <directory>', "the program's root, which native modules are loaded from (default: the compiled program's directory)")
  .action(testPrograms);

const generators = program.command('generate').description('Generate a description of a Cant program for other tools');

generators
  .command('openapi')
  .description("Describe a program's HTTP API as an OpenAPI 3.1 document, in JSON")
  .argument('<file>', "the program's entry .cant file, or a compiled program's .json file")
  .option('-o, --output <file>', 'where to write the document (default: standard output)')
  .option('--title <text>', "the API's name (default: the entry file's name)")
  .option('--api-version <version>', "the API's version (default: 0.0.0)")
  .action(generateOpenApi);

generators
  .command('sql')
  .description("Write the SQL that creates the tables for a data store's entities, in the dialect that the store uses")
  .argument('<file>', "the program's entry .cant file, or a compiled program's .json file")
  .option('-o, --output <file>', 'where to write the SQL (default: standard output)')
  .option('--store <name>', 'the data store to create tables for, if several use SQL')
  .option('--root <directory>', "the program's root, which data stores are loaded from (default: the compiled program's directory)")
  .action(generateSql);

program
  .command('version')
  .description('Print the version of Cant')
  .action(() => {
    console.log(`cant ${VERSION}`);
  });

await program.parseAsync();
