import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { isTraced } from '@dancrumb/cant-interpreter';
import type * as Api from '@opentelemetry/api';
import type * as Sdk from '@opentelemetry/sdk-node';

/**
 * Starts and stops OpenTelemetry's SDK for `cant run` (docs/adr/0056-opentelemetry-traces.md). The
 * interpreter makes the spans. The SDK is an optional peer, so it is only loaded when the
 * `OTEL_*` environment variables ask for traces. Nothing that goes wrong here stops a program.
 */

const SDK = '@opentelemetry/sdk-node';

/** How long to wait for the last spans to be sent, in milliseconds. */
const STOP_TIMEOUT = 5000;

type Environment = Record<string, string | undefined>;

const valueOf = (env: Environment, name: string): string => (env[name] ?? '').trim();

/** Whether the environment asks for traces. An empty variable is the same as one that isn't set. */
export function wantsTraces(env: Environment): boolean {
  const exporters = valueOf(env, 'OTEL_TRACES_EXPORTER').split(',').map((name) => name.trim().toLowerCase());
  if (valueOf(env, 'OTEL_SDK_DISABLED').toLowerCase() === 'true' || exporters.includes('none')) {
    return false;
  }
  return ['OTEL_TRACES_EXPORTER', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_CONFIG_FILE'].some((name) => valueOf(env, name) !== '');
}

/** The name to give a program's service, such as `todo` for `todo.cant`, unless the environment names it. */
export function serviceName(file: string, env: Environment): string | undefined {
  const named = valueOf(env, 'OTEL_SERVICE_NAME') !== '' || /(?:^|,)\s*service\.name\s*=/.test(valueOf(env, 'OTEL_RESOURCE_ATTRIBUTES'));
  return named ? undefined : basename(file).replace(/(?:\.compiled)?\.json$|\.cant$/, '');
}

/** The SDK, and the copy of the API that it uses, from the first place that has it. */
function loadSdk(places: string[]): { sdk: typeof Sdk; api: typeof Api } | undefined {
  for (const place of places) {
    const require = createRequire(place);
    let path: string;
    try {
      path = require.resolve(SDK);
    } catch {
      continue;
    }
    return { sdk: require(path) as typeof Sdk, api: createRequire(path)('@opentelemetry/api') as typeof Api };
  }
  return undefined;
}

const warn = (message: string): void => {
  console.error(`warning: ${message}`);
};

/** Send the SDK's messages to standard error, each of them once, since standard output is the program's own. */
function logMessages({ diag, DiagLogLevel }: typeof Api, level: string): void {
  const seen = new Set<string>();
  const log = (message: string, ...details: unknown[]): void => {
    const text = [message, ...details.map((detail) => (typeof detail === 'string' ? detail : JSON.stringify(detail)))].join(' ');
    if (!seen.has(text)) {
      seen.add(text);
      console.error(`OpenTelemetry: ${text}`);
    }
  };
  const levels: Record<string, Api.DiagLogLevel> = { ...DiagLogLevel } as never;
  diag.setLogger({ error: log, warn: log, info: log, debug: log, verbose: log }, { logLevel: levels[level] ?? DiagLogLevel.WARN, suppressOverrideMessage: true });
}

export interface Tracing {
  /** Send the spans that are left, and give whether that finished. If it didn't, something can still keep the process alive. */
  stop: (timeout?: number) => Promise<boolean>;
}

/**
 * Start recording traces, if the environment asks for them and nothing else is already doing it.
 *
 * @param file the program, whose name its service is given.
 * @param root the program's root, where the SDK is looked for if it isn't installed with `cant`.
 */
export function startTracing(file: string, root: string, places = [import.meta.url, join(root, 'package.json')]): Tracing | undefined {
  const { env } = process;
  if (!wantsTraces(env) || isTraced()) {
    return undefined;
  }

  let sdk: ReturnType<typeof Sdk.startNodeSdk>;
  const detectors = valueOf(env, 'OTEL_NODE_RESOURCE_DETECTORS');
  try {
    const loaded = loadSdk(places);
    if (loaded === undefined) {
      warn(`the OTEL_* environment variables ask for traces, but ${SDK} isn't installed, so none are recorded. Install it where cant is installed, such as with \`npm install --global ${SDK}\`, or set OTEL_SDK_DISABLED=true.`);
      return undefined;
    }
    const name = serviceName(file, env);
    const level = valueOf(env, 'OTEL_LOG_LEVEL').toUpperCase();
    if (detectors === '') {
      // By default, the SDK also records the names of the computer and the user, and the command line.
      env.OTEL_NODE_RESOURCE_DETECTORS = 'service';
    }
    sdk = loaded.sdk.startNodeSdk({
      // Until its logger is replaced, the SDK writes anything below a warning to standard output.
      logLevel: level === 'NONE' || level === 'ERROR' ? level : 'WARN',
      ...(name !== undefined && { resourceAttributes: { 'service.name': name } }),
      metricReaders: [],
      logRecordProcessors: [],
    });
    logMessages(loaded.api, level);
  } catch (caught) {
    warn(`traces can't be recorded: ${caught instanceof Error ? caught.message : String(caught)}`);
    return undefined;
  } finally {
    if (detectors === '') {
      delete env.OTEL_NODE_RESOURCE_DETECTORS;
    }
  }
  if (!isTraced()) {
    warn(`no traces are recorded. Either OpenTelemetry's configuration is wrong, or ${SDK} uses an older copy of @opentelemetry/api than cant does, and needs updating.`);
  }

  return {
    stop: async (timeout = STOP_TIMEOUT) => {
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        sdk.shutdown().then(() => 'sent' as const, () => 'failed' as const),
        new Promise<'late'>((resolve) => {
          timer = setTimeout(resolve, timeout, 'late');
        }),
      ]);
      clearTimeout(timer);
      if (outcome !== 'sent') {
        warn("some traces couldn't be sent.");
      }
      return outcome !== 'late';
    },
  };
}
