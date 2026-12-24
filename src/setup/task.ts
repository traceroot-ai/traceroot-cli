import { posix, relative, resolve } from "node:path";
import { setupCommand } from "./invocation.js";
import { AGENT_FLUSH_INTERVAL_SEC } from "./launch.js";
import type { ResolvedSdk } from "./sdk.js";
import { installCommand } from "./sdk.js";
import type { DetectedService } from "./types.js";

/** The fence tag the agent must use for its machine-readable completion block. */
export const COMPLETION_FENCE = "json traceroot-setup-result";

const tsFlush = 'await TraceRoot.flush().catch(() => console.warn("Trace export failed"))';

export interface BuildSetupTaskInput {
  service: DetectedService;
  /** Repository root, so an absolute interpreter can be named from the service. */
  root: string;
  sdk: ResolvedSdk;
  /** Display path of the installed skill, e.g. `.claude/skills/traceroot-instrument-repo`. */
  skillPath: string;
  /** Command the agent should run to verify the app, when one was detected. */
  verifyCommand: string | null;
  /**
   * Interactive agents may ask the user questions. Background agents must abort
   * instead of guessing — without this distinction a non-interactive agent
   * either hangs or invents an answer.
   *
   * False only for the agent setup launches itself, and that is the run every
   * claim about the launch describes: it runs captured, under the permissions
   * setup gave it, with the key in its environment when no file holds it. The
   * task file is the same task handed to an agent the user opens, where none of
   * that is true, so those claims are made only when this is false.
   */
  interactive: boolean;
  /** Evidence that traceroot is already present, so the agent extends rather than duplicates. */
  existingInstrumentation: string[];
  /** Virtualenv interpreter to install into and run with, when one was found. */
  pythonInterpreter?: string | null;
  /** Env files near the service, named so the agent does not go hunting. */
  envFiles?: readonly string[];
  /**
   * Every file the application can read the traceroot credential out of — the
   * same list `buildAgentEnv` is given, settled once by the caller so the two
   * cannot come to disagree.
   *
   * Only its emptiness is read here, because the files themselves are already
   * named to the agent as {@link envFiles}: it decides which channel the hard
   * rules describe, and `buildAgentEnv` withholds the variable over exactly the
   * same answer.
   *
   * Required rather than optional: an optional one is satisfied by omitting
   * it, and omitting it here tells the agent its key is in an environment the
   * launch has just withheld it from — which is the one thing this field exists
   * to prevent.
   */
  credentialFiles: readonly string[];
  /**
   * Which of {@link envFiles} holds the traceroot key, relative to the agent's
   * working directory. Null when no credential file was written — a tracked env
   * file is refused, and a key that already resolved from the user's own
   * environment is never written to one at all.
   *
   * It is one of `envFiles`, not a file of its own: the credential goes into the
   * project's `.env` now, so the agent loads one file and gets both. Naming it
   * separately buys one sentence — that this load is what keeps tracing working
   * after the run ends — and nothing else.
   */
  credentialEnvFile?: string | null;
}

function bullet(lines: string[]): string {
  return lines.map((line) => `- ${line}`).join("\n");
}

/**
 * Renders the instrumentation task handed to the coding agent.
 *
 * The prompt is scoped to exactly one service, chosen by the CLI before the
 * agent starts — the agent is never asked to pick, because a wrong pick produces
 * a confident, wrong success. It carries an exact SDK version rather than
 * "install the latest", so two runs of `traceroot setup` install the same thing.
 * It contains no credentials. Where the key is instead depends on the channel
 * the run settled: a file the application loads in the ordinary case, and the
 * agent's own process environment when there is no such file — `buildAgentEnv`
 * decides that over the same `credentialFiles`, and the hard rules below say
 * which it was.
 *
 * The final section defines "done" as the application having run once, and not
 * as a permalink: neither SDK prints one, so a step that waited for it waited
 * forever. The CLI establishes the trace itself, by polling — the completion
 * block below is diagnostics, never the pass/fail signal.
 */
/**
 * The env file as the entry point itself sees it.
 *
 * `detectEnvFiles` names the file relative to the service directory, which is
 * where the agent is standing. The instruction it ends up in is not run from
 * there, though — it is a line of the application's own source, and
 * `python api/main.py` from the repository root resolves `"./.env"` against the
 * repository root, finds nothing, and says nothing. Tracing is then silently
 * off behind a line in the entry point that looks right.
 *
 * So the path is re-expressed against the entry point's own directory, to be
 * anchored on that file's own location at runtime.
 */
function entryRelativeEnvFile(envFile: string, entryPoint: string): string {
  // Forward slashes throughout: this becomes a path inside a source string
  // literal, where a Windows separator would read as an escape.
  const slashed = (path: string): string => path.replaceAll("\\", "/");
  return posix.relative(posix.dirname(slashed(entryPoint)), slashed(envFile));
}

/**
 * What the load points at when no entry point was detected.
 *
 * The depth of the file the agent picks is the whole content of that path, and
 * detection did not establish it. Assuming the service root — which is what
 * this used to do — writes `.env` into a `src/main.py` that needed `../.env`,
 * and neither loader complains: python-dotenv treats a missing file as a no-op
 * and dotenv returns an error nobody reads. The application starts, emits
 * nothing, and the run spends its whole trace timeout before reporting that the
 * instrumented path never ran.
 *
 * A placeholder cannot be mistaken for a working path, and step 6 says in
 * prose whose job it is to replace it.
 */
const ENV_PATH_PLACEHOLDER = "<path from this file to the env file>";

function envPathFor(envFile: string, entryPoint: string | null): string {
  return entryPoint === null ? ENV_PATH_PLACEHOLDER : entryRelativeEnvFile(envFile, entryPoint);
}

/** The load a Python entry point performs, anchored on its own location. */
function loadDotenvCall(envFile: string, entryPoint: string | null): string {
  return `load_dotenv(Path(__file__).resolve().parent / "${envPathFor(envFile, entryPoint)}")`;
}

/**
 * The load a Node entry point performs, anchored on its own location.
 *
 * `import "dotenv/config"`, which this instruction used to show, is wrong in
 * two independent ways. It resolves against `process.cwd()` rather than against
 * the entry point — the same mistake the Python form above exists to avoid —
 * and it reads `.env` and only `.env`, while the credential goes wherever
 * `chooseCredentialEnvFile` put it, which is an existing `.env.local` where the
 * project has one. A Node service whose key went there, told to load
 * `dotenv/config`, starts with no traceroot credential and nothing printed.
 *
 * `new URL(..., import.meta.url)` is the ESM counterpart of Python's `__file__`
 * anchor, and dotenv accepts a URL for `path`. The CommonJS form is named
 * beside it rather than guessed at: which module system the entry point uses is
 * not something detection establishes.
 */
function loadDotenvCallTs(envFile: string, entryPoint: string | null): string {
  return `config({ path: new URL("${envPathFor(envFile, entryPoint)}", import.meta.url) })`;
}

/** The package `sdkPackageFor` installs for a Mastra service in place of the core SDK. */
const MASTRA_SDK = "@traceroot-ai/mastra";

/**
 * Mastra's own observability package, which the Mastra snippet imports.
 *
 * `@traceroot-ai/mastra` builds its exporter on it and lists it as a peer
 * dependency rather than a dependency, so installing the SDK alone does not
 * guarantee it is there. A Mastra project often has it already, and
 * reinstalling it unpinned would move a version the project chose, so it is
 * installed only where the manifest does not list it.
 */
const MASTRA_OBSERVABILITY = "@mastra/observability";

/** The install for {@link MASTRA_OBSERVABILITY}, in the service's own package manager. */
function mastraObservabilityInstall(service: DetectedService): string {
  // Unpinned: it has to match the project's `@mastra/core`, which setup does
  // not read, and the package manager resolves that.
  return installCommand(
    { package: MASTRA_OBSERVABILITY, version: "latest", source: "bundled" },
    service,
  );
}

/**
 * The canonical initialization block, spelled out rather than described.
 *
 * An agent handed a description rather than the code runs consecutive
 * introspection calls — `dir(traceroot)`, the version, the `Integration`
 * members, the module path — before writing a line. Telling it to introspect
 * *once* instead of repeatedly does not help: telling someone how to look a
 * thing up does not stop them looking it up. Leaving nothing to look up does.
 *
 * The snippet is the shape, not the answer — the agent still has to place it in
 * a real entry point, pick the right integration, and decide what to wrap. What
 * it no longer has to do is discover what the package exports.
 *
 * The shape now includes where the pair goes, because where it went was modelled
 * here too. A load and an `initialize()` at module scope run on import, and a
 * project's test suite imports its entry point; `observe` starts the SDK itself
 * when nothing else has, so every test that touches an instrumented function
 * exported a trace of its own, each indistinguishable from the application's.
 * Three extra lines put the pair inside the `__main__` guard, where it runs when
 * the application does.
 *
 * The guard keeps the load off the import path. It does not keep the tests
 * quiet on its own: `observe` starts the SDK whenever `TRACEROOT_API_KEY` is in
 * the environment, and the key gets there without the entry point's help — the
 * agent's own environment, a shell export, an older `load_dotenv()` at module
 * scope that the application already had. A real run's suite did exactly that
 * with `initialize()` correctly under the guard. So the task also has the agent
 * run the suite with `TRACEROOT_ENABLED=false`, which is what actually keeps it
 * out of the user's project.
 *
 * The snippet imports from the package step 2 installed, and only names that
 * package exports. The Node one used to be the Python SDK's shape transcribed:
 * a bare `initialize()` that instruments nothing in an ES module, and, for a
 * Mastra service, an import from a package nothing had installed.
 */
function initSnippet(
  service: DetectedService,
  sdk: ResolvedSdk,
  envFiles: readonly string[],
): string {
  const [envFile] = envFiles;
  if (sdk.package === MASTRA_SDK) {
    // An exporter on the application's own `Mastra` instance: the package has
    // no `initialize()`, and does not bring the core SDK with it. The exporter
    // reads the key in its constructor and stays disabled if it was not there,
    // so the load goes before the construction rather than into a function
    // that runs later. Which file constructs the instance is not something
    // detection establishes, so the path is left for the agent to measure.
    const load =
      envFile === undefined
        ? { imports: [] as string[], call: [] as string[] }
        : {
            imports: ['import { config } from "dotenv";'],
            call: [
              "// Before the instance below is constructed: the exporter reads the key then.",
              `${loadDotenvCallTs(envFile, null)};   // the app's own credentials`,
              "",
            ],
          };
    return [
      "```typescript",
      ...load.imports,
      `import { Observability } from "${MASTRA_OBSERVABILITY}";`,
      `import { TraceRootExporter } from "${MASTRA_SDK}";`,
      "",
      ...load.call,
      "// The Mastra instance this application already constructs: add the option, keep the rest.",
      "export const mastra = new Mastra({",
      "  observability: new Observability({",
      "    configs: {",
      "      traceroot: {",
      '        serviceName: "mastra",',
      "        exporters: [new TraceRootExporter()],   // reads TRACEROOT_API_KEY",
      "      },",
      "    },",
      "  }),",
      "});",
      "```",
    ].join("\n");
  }
  if (service.language !== "python") {
    // The env load, named rather than imported for its side effect — and both
    // it and `initialize()` inside the function the file runs, not at module
    // scope.
    //
    // `import "dotenv/config"` is what this used to show, and it reads `.env`
    // resolved against `process.cwd()` — neither this file's directory nor
    // necessarily the file the credential went into, which is wherever
    // `chooseCredentialEnvFile` put it. The explicit call names the file setup
    // actually wrote and anchors it on the entry point.
    //
    // Module scope is the other half of it, and the reason the comment that
    // used to sit above `initialize()` here is gone. Module scope runs on
    // import, so a test suite that imports this module loads the credential and
    // starts the SDK, and then every test reaching an instrumented function
    // exports a trace of its own. `observe(options, fn, ...args)` invokes rather
    // than wraps, auto-initializing at call time when `TRACEROOT_API_KEY` is
    // set, so there is no module-scope wrapper to arm either — with the load
    // inside the function, importing the module loads no credential. It can
    // still export, whenever the key reaches the test process some other way,
    // which is why the task runs the suite with `TRACEROOT_ENABLED=false`
    // rather than trusting the placement to keep it quiet. And the claim
    // that `initialize()` must precede the provider's import was never true of
    // this SDK: the instrumentors patch the provider's class methods through
    // `wrapt`, which does not care whether it was imported first. What it has to
    // precede is the first model call and the first `observe`.
    //
    // `instrumentModules`, naming the provider, because without it
    // `initialize()` falls back to hooking `require()`, and an ES module — which
    // this snippet is, anchored on `import.meta.url` — never goes through it. A
    // bare `initialize()`, which is what this used to show, instrumented nothing.
    const load =
      envFile === undefined
        ? { imports: [] as string[], call: [] as string[] }
        : {
            imports: ['import { config } from "dotenv";'],
            call: [
              `  ${loadDotenvCallTs(envFile, service.entryPoint)};   // the app's own credentials`,
            ],
          };
    return [
      "```typescript",
      ...load.imports,
      'import { TraceRoot } from "@traceroot-ai/traceroot";',
      'import OpenAI from "openai";   // the provider library, imported wherever it already was',
      "",
      "// The function this file calls when it is run directly — not module scope.",
      "async function main() {",
      ...load.call,
      "  TraceRoot.initialize({ instrumentModules: { openAI: OpenAI } });   // name the library this app uses",
      "  await run();   // whatever this file already does",
      "}",
      "",
      "main();   // however this file already starts itself",
      "```",
    ].join("\n");
  }
  const dotenvImports =
    envFile === undefined ? [] : ["from pathlib import Path", "from dotenv import load_dotenv", ""];
  // Indented, because it belongs to the guard below rather than to the module.
  const credentialLoad =
    envFile === undefined
      ? []
      : [`    ${loadDotenvCall(envFile, service.entryPoint)}   # the app's own credentials`];
  return [
    "```python",
    ...dotenvImports,
    "import traceroot",
    "from traceroot import Integration, observe",
    "",
    "import anthropic   # the provider library, imported wherever it already was",
    "",
    "",
    'if __name__ == "__main__":',
    ...credentialLoad,
    "    traceroot.initialize(integrations=[Integration.ANTHROPIC])   # name the library this app uses",
    "    main()   # whatever this file already calls to run",
    "```",
    "",
    "and, for a short-lived script only, `traceroot.flush()` before exit.",
  ].join("\n");
}

/**
 * Step 3's account of the TypeScript SDK, where the Python one lists its
 * `Integration` members.
 *
 * The Python list used to render here for every language, under a "verified
 * against" line naming the Node package — which exports neither `Integration`
 * nor `using_attributes`, and has `flush` only as `TraceRoot.flush()`. These
 * names are read from `@traceroot-ai/traceroot` 0.5.0 and 0.6.0, whose
 * `InitializeOptions` take the same `instrumentModules` keys.
 */
function typescriptApi(): string {
  return `\`instrumentModules\` is what instruments the provider. Name each library this application
calls, set to the module it imports, and leave out the ones it does not. Without it, \`initialize()\`
auto-instruments only modules loaded with \`require()\` — CommonJS — so in an ES module it
instruments nothing. The keys it takes in \`@traceroot-ai/traceroot\`:

\`\`\`
openAI  anthropic  langchain  bedrock  typeSafe  claudeAgentSDK  openaiAgents  piCodingAgent
piAgentCore
\`\`\`

LangChain's key takes \`@langchain/core/callbacks/manager\`, not the LangChain class, and the Vercel
AI SDK needs no key at all; the skill's TypeScript reference covers both. For step 4, spans come
from \`observe\`, user and session from \`usingAttributes\`, all from \`@traceroot-ai/traceroot\`.
Before a short-lived script exits, use \`${tsFlush}\` so an export failure preserves the script's result. If an import fails when
you run the app, read the error and fix it then.`;
}

/**
 * Step 3 for a Mastra service, which installs {@link MASTRA_SDK} and not the
 * core SDK.
 *
 * None of the other branch carries over. The package has no `initialize()` to
 * place and does not depend on `@traceroot-ai/traceroot`, so every name that
 * branch teaches — `initialize`, `observe`, `usingAttributes` — is one this
 * service cannot import, and the snippet that used to render here imported
 * them from a package nothing had installed.
 */
function mastraInitialization(
  service: DetectedService,
  sdk: ResolvedSdk,
  envFiles: readonly string[],
): string {
  const [envFile] = envFiles;
  const placeholder =
    envFile === undefined
      ? ""
      : `

The load's path is a placeholder. Setup does not know which file constructs the instance, so it
cannot measure the path for you: replace it with the path from that file out to \`${envFile}\`. A
load that resolves to nothing raises nothing — the application starts and emits no trace.`;
  return `In the service at \`${service.path}\`, traceroot is an exporter on the application's own
\`Mastra\` instance, and there is no \`initialize()\` to call. Add it to the \`new Mastra({ ... })\`
this application already constructs, wherever that is. \`TraceRootExporter\` reads
\`TRACEROOT_API_KEY\` when it is constructed, and one constructed without it stays off, so anything
that loads the credential has to run before that construction.

${initSnippet(service, sdk, envFiles)}

If that constructor already has an \`observability\` option, add the exporter to the \`exporters\` of
the config it already has rather than adding a second config.${placeholder}

\`${MASTRA_SDK}\` exports the exporter and its config type, and does not install
\`@traceroot-ai/traceroot\`, so nothing from that package is available in this service: do not
import from it. Mastra traces its own agent runs, tool calls and model calls through the exporter.
If an import fails when you run the app, read the error and fix it then.`;
}

/**
 * Step 4 for a Mastra service, in place of the span-by-span bar the other
 * branch sets.
 *
 * That bar is met with `observe` and `usingAttributes`, which come from a
 * package a Mastra service does not install, so asking for it there sends the
 * agent to import one. Mastra emits the tree itself — agent run, workflow run
 * and step, model generation, tool and MCP tool call — and the exporter
 * converts every span it is handed, errors included. What it does not get is
 * the user and the session: it reads them from `userId` and `sessionId` span
 * metadata only, while Mastra puts `resourceId` and `threadId` there, and
 * `tracingOptions.metadata` is how a run's caller adds to the root span's.
 * Read from `@traceroot-ai/mastra` 0.1.1 and `@mastra/core` 1.22.0.
 */
function mastraSpans(): string {
  return `Write no spans by hand in this service. Mastra traces its own work, and the exporter from step 3
sends all of it: each agent run as the root of its trace, each workflow run and step, each model call
with its provider, model and token usage, and each tool call, MCP tools included, with its input,
output and any error. That is the tree this step builds by hand in other applications, and there is
nothing to add to it: an external call made inside a tool or a workflow step is timed by that tool's
or step's own span.

The user and the session are the one thing to add. Mastra records each agent run's \`resourceId\` and
\`threadId\`, but as plain metadata: the exporter reads the user and the session from \`userId\` and
\`sessionId\` metadata only. Pass those where the application starts a run, and the exporter puts
them on the run's root span:

\`\`\`typescript
await agent.generate(messages, {   // the call this application already makes
  tracingOptions: { metadata: { userId, sessionId } },
});
\`\`\`

\`agent.stream()\` and a workflow run's \`start()\` take the same option. The table in the skill's
analyse step is for deciding what the two values are, not whether to attach them. That option is the
only code this step adds.`;
}

/**
 * The virtualenv this task tells a service with none of its own to create.
 *
 * Named once so the prose that recommends it and `taskInterpreters`, which says
 * what the agent is allowed to execute, cannot come to disagree.
 */
const FALLBACK_INTERPRETER = "./.venv/bin/python";

/**
 * The shortest unambiguous way to name an interpreter from the service directory.
 *
 * Returns a relative path when the interpreter is inside the repository, and the
 * absolute path otherwise. A relative path that climbs out of the tree entirely
 * is harder to read than the absolute one it replaces, so it is not used.
 */
function relativeInterpreter(interpreter: string, root: string, servicePath: string): string {
  // Outside the repository: a relative path would climb out of the tree and be
  // harder to read than the absolute one it replaces.
  if (relative(root, interpreter).startsWith("..")) {
    return interpreter;
  }
  const serviceDir = servicePath === "." ? root : resolve(root, servicePath);
  const rel = relative(serviceDir, interpreter);
  // `./` unless it already climbs: a leading-dot directory like `.venv` is a
  // relative path that still needs the prefix to read as one in a shell.
  return rel.startsWith("..") ? rel : `./${rel}`;
}

/**
 * Every spelling of the interpreter this task tells the agent to run.
 *
 * Whoever launches the agent has to permit each of them. A permission rule
 * matches the start of a command literally, so permitting one spelling while
 * the task recommends another refuses the command the task just gave — and a
 * refusal there costs the whole run, because the code gets instrumented and
 * nothing is allowed to execute it.
 *
 * There are two because the task names the interpreter twice: absolutely in
 * the install step and relatively in the run command (see
 * `relativeInterpreter`). The install step also single-quotes it for the shell;
 * that spelling is read off the command itself, by {@link leadingProgram}, so
 * the quoting is written in one place. `null` is a service with no virtualenv
 * at all, where the task's own advice is to create one and use it from then on.
 */
export function taskInterpreters(
  interpreter: string | null,
  root: string,
  servicePath: string,
): string[] {
  if (interpreter === null) {
    return [FALLBACK_INTERPRETER];
  }
  const named = relativeInterpreter(interpreter, root, servicePath);
  // One spelling for an interpreter outside the tree: there the task names the
  // absolute path in both places.
  return named === interpreter ? [interpreter] : [interpreter, named];
}

/**
 * The command the task tells the agent to run the service with.
 *
 * Named rather than inlined because the launch has to allow the program it
 * starts with — see {@link taskPrograms} — and a second copy of this expression
 * is a second thing to keep in step.
 */
function serviceRunLine(
  service: DetectedService,
  root: string,
  pythonInterpreter: string | null,
): string {
  const entry = service.entryPoint ?? "<entry point>";
  // Per language: a Node service was being told to run its entry point with a
  // Python interpreter.
  return service.language === "python"
    ? `${pythonInterpreter === null ? "python3" : relativeInterpreter(pythonInterpreter, root, service.path)} ${entry}`
    : entry.endsWith(".ts")
      ? `npx tsx ${entry}`
      : `node ${entry}`;
}

/**
 * The program a command starts with, as a permission rule has to name it, or
 * null when there is nothing for a rule to name.
 *
 * Taken as written, quotes included, because a rule matches the start of a
 * command literally. `installCommand`'s pip branch single-quotes an absolute
 * interpreter, closing and re-opening around any `'` in the path, so that
 * command starts with `'<path>'`, a prefix `Bash(<path>:*)` does not name. The
 * word is kept whole rather than split on whitespace, which would cut a path
 * with a space in two, and rather than un-escaped, which would be a second
 * place that has to agree with how it was quoted.
 */
function leadingProgram(command: string): string | null {
  const trimmed = command.trim();
  if (trimmed === "") {
    return null;
  }
  if (trimmed.startsWith("'")) {
    // One shell word: single-quoted runs, with an escaped `'` between them.
    return /^(?:'[^']*'|\\')+/.exec(trimmed)?.[0] ?? null;
  }
  return trimmed.split(/\s+/)[0] ?? null;
}

/**
 * Every program the rendered task tells the agent to execute.
 *
 * Derived from the functions that render the task, not listed again beside
 * them. A program the task names and the launch does not allow is simply
 * refused in a headless run — `buildInvocation` says what that costs — and the
 * two lists drifted apart exactly once already: the task has told a TypeScript
 * service to run `npx tsx <entry>`, a Poetry or Bun project to install with its
 * own package manager, and a pip or Poetry project to check itself with
 * `pytest`, since before any of them were allowed.
 *
 * All three commands, because all three are commands the task hands over in
 * full and expects to be run on the first attempt: step 2 installs, step 5
 * checks, and the service facts say how to run it. The check is no wider a
 * permission than the other two — the run line already executes the project's
 * own code, and what this list scopes is which programs may be started, not
 * whether the project's code may run at all.
 *
 * Scoped to this run's own commands rather than to every command any run could
 * name, so a Python service does not hand the agent a rule for `bun`.
 */
export function taskPrograms(
  input: Pick<
    BuildSetupTaskInput,
    "service" | "root" | "sdk" | "pythonInterpreter" | "verifyCommand"
  >,
): string[] {
  const { service } = input;
  const python = input.pythonInterpreter ?? null;
  const programs = new Set(taskInterpreters(python, input.root, service.path));
  for (const command of [
    serviceRunLine(service, input.root, python),
    installCommand(input.sdk, service, service.language, python),
    // Null when no check was detected, where the task tells the agent to find
    // the project's own — which is a command nobody here can name, so there is
    // nothing to allow and `leadingProgram` is never asked.
    input.verifyCommand,
  ]) {
    const program = command === null ? null : leadingProgram(command);
    if (program !== null) {
      programs.add(program);
    }
  }
  return [...programs];
}

/**
 * The frameworks `detectStack` names whose application is a server: it runs
 * until it is stopped, and the outermost span goes on a request handler, which
 * runs only when a request arrives.
 *
 * Read off the labels detection already assigns rather than detected again.
 * Running such an application "once", as the task asks of everything else,
 * starts a process that never returns and sends nothing, so the trace wait ran
 * its whole budget and then said the code path never ran.
 */
const SERVER_FRAMEWORKS: ReadonlySet<string> = new Set([
  "next",
  "nestjs",
  "fastify",
  "express",
  "hono",
  "koa",
  "fastapi",
  "django",
  "flask",
  "litestar",
]);

/** Whether a service on this framework only emits a trace when it is sent a request. */
export function servesRequests(framework: string | null): boolean {
  return framework !== null && SERVER_FRAMEWORKS.has(framework);
}

/**
 * The one command that gets a trace out of a server: start it, send it one
 * request, wait for the export, stop it.
 *
 * One command, because the parts do not work apart. The run line never
 * returns, so nothing after it in the same command runs; a server started in
 * the background is a second process the agent has to find and stop again;
 * and the request needs a program, and `curl` is not one the agent may run. So
 * the whole thing is a script for a program it may run: the run line's own
 * interpreter for Python, which `taskPrograms` already permits, and `node`
 * for the rest. Inline, because the task forbids creating files.
 *
 * One line, too, with no `&&`. A permission rule is matched against the
 * command, and nothing has established that a headless agent's
 * `Bash(node:*)` passes a command with newlines in it without asking, which
 * in a headless run is a refusal. Python's `-c` takes only simple statements
 * after a `;`, so its loop and its `try` run through `exec`, and the two parts
 * the agent edits, `url` and `cmd`, are set before it in plain code.
 *
 * The server gets its own process group and the whole group is stopped,
 * because the run line is often a wrapper (`npx tsx`, `npm run dev`, a
 * reloader) and stopping only the wrapper leaves the server holding its port.
 * It also gets the short flush interval itself, so the two-second wait holds
 * for an agent this CLI did not launch, which reads the same task from the
 * task file. Every wait is bounded, so the command ends inside the two minutes
 * the task asks the agent to allow it, and a server that is listening within a
 * few seconds is done in well under ten. A Ctrl-C or a SIGTERM that ends the
 * command stops the group first, or the server outlives it on its port.
 *
 * An application that exits before it answers was a script after all, whose
 * one run is the job, so the command then exits 0 only if the application did:
 * its exit code means done in both cases.
 */
function exerciseServerCommand(service: DetectedService, runLine: string): string {
  const port = service.framework === "flask" ? 5000 : service.language === "python" ? 8000 : 3000;
  const url = `"http://localhost:${port}/"`;
  const interval = AGENT_FLUSH_INTERVAL_SEC;
  if (service.language === "python") {
    const machinery = [
      "import signal, subprocess, time, urllib.error, urllib.request",
      "server = subprocess.Popen(cmd, start_new_session=True, env=env)",
      "signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))",
      "direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))",
      "status, exited, deadline = 0, None, time.time() + 30",
      "try:",
      "    while not status and server.poll() is None and time.time() < deadline:",
      "        try:",
      "            status = direct.open(url, timeout=60).status",
      "        except urllib.error.HTTPError as error:",
      "            status = error.code",
      "        except OSError:",
      "            time.sleep(0.5)",
      "    exited = None if status else server.poll()",
      '    print("request status:", status or ("no answer from " + url + " in 30 s" if exited is None else "none, the application exited with code " + str(exited) + " before it answered"), flush=True)',
      "    time.sleep(2)",
      "finally:",
      "    for sig in (signal.SIGINT, signal.SIGKILL):",
      "        try:",
      "            os.killpg(server.pid, sig)",
      "            server.wait(5)",
      "        except (ProcessLookupError, subprocess.TimeoutExpired):",
      "            pass",
      "sys.exit(0 if 200 <= status < 400 or exited == 0 else 1)",
    ].join("\n");
    return `${leadingProgram(runLine) ?? "python3"} -c '${[
      "import os, sys",
      `url = ${url}`,
      `cmd = [sys.executable, ${scriptLiteral(service.entryPoint ?? "<entry point>")}]`,
      `env = {**os.environ, "TRACEROOT_FLUSH_INTERVAL": "${interval}"}`,
      `exec(${scriptLiteral(machinery)})`,
    ].join("; ")}'`;
  }
  return `node -e '${[
    'const { spawn } = require("node:child_process");',
    `const url = ${url};`,
    `const server = spawn(${scriptLiteral(runLine)}, { shell: true, stdio: "inherit", detached: true, env: { ...process.env, TRACEROOT_FLUSH_INTERVAL: "${interval}" } });`,
    "const stop = (signal) => { try { process.kill(-server.pid, signal); } catch {} };",
    'for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stop("SIGKILL"); process.exit(1); });',
    "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));",
    "(async () => {",
    "let status = 0;",
    "const deadline = Date.now() + 30000;",
    "while (!status) {",
    "if (server.exitCode !== null || Date.now() > deadline) break;",
    "try { status = (await fetch(url, { signal: AbortSignal.timeout(60000) })).status; } catch { await sleep(500); }",
    "}",
    "const exited = status ? null : server.exitCode;",
    'console.log("request status:", status || (exited === null ? "no answer from " + url + " in 30 s" : "none, the application exited with code " + exited + " before it answered"));',
    "await sleep(2000);",
    'stop("SIGINT");',
    'await Promise.race([new Promise((resolve) => server.once("exit", resolve)), sleep(2000)]);',
    'stop("SIGKILL");',
    "process.exit([2, 3].includes(Math.floor(status / 100)) || exited === 0 ? 0 : 1);",
    "})();",
  ].join(" ")}'`;
}

/**
 * `value` as a string literal that JavaScript and Python both read back as
 * `value`, inside the command's single quotes.
 *
 * A JSON string is a valid literal in both: `\n` and `\"` escapes. JSON leaves
 * a `'` as it is, and one in an entry point's path would end the quotes early,
 * so it is written `\u0027`, which both read as `'`.
 */
function scriptLiteral(value: string): string {
  return JSON.stringify(value).replaceAll("'", "\\u0027");
}

export function buildSetupTask(input: BuildSetupTaskInput): string {
  const { service, sdk, skillPath, verifyCommand, interactive } = input;
  const python = input.pythonInterpreter ?? null;
  const envFiles = input.envFiles ?? [];
  // Held separately so it is narrowed where the instruction is built: the
  // section exists only because there is a file to name.
  const envFile = envFiles[0] ?? null;
  const credentialEnvFile = input.credentialEnvFile ?? null;

  // Where the agent's own credential is, which is no longer always "in your
  // environment". `buildAgentEnv` withholds the variable whenever a file the
  // application loads holds the key, so that nothing the agent runs incidentally
  // — the project's own test suite above all — can export a trace of its own.
  //
  // Said flatly, as this rule used to say it, that is a claim the agent acts on:
  // it is told not to grep for the variable and, if the SDK reports no
  // credential, to report that rather than to check the load that would fix it.
  const whereTheKeyIs =
    input.credentialFiles.length === 0
      ? "`TRACEROOT_API_KEY` is already set in your environment — checked before you started. Do " +
        "not confirm it, print it or grep for it. If the SDK reports at runtime that it is " +
        "missing, say so in your report."
      : "`TRACEROOT_API_KEY` is **not** in your environment — a file the application loads holds " +
        "it instead, and the load you add in step 3 is what gets it to the SDK. Do not print it, " +
        "grep for it or copy it anywhere else. If the SDK reports at runtime that it is missing, " +
        "that load is the first thing to check.";
  // Both of those describe the environment `buildAgentEnv` builds, and an agent
  // the user opens has the user's own instead: nothing put the key there when
  // no file holds it, and nothing took it out when one does. So the task file
  // says only where the application gets the key from.
  const handedOverKey =
    input.credentialFiles.length === 0
      ? "`traceroot setup` did not put `TRACEROOT_API_KEY` in a file the application loads, so " +
        "the application has to read it from the environment it is started in. Do not print it, " +
        "grep for it or write it into a file. If the SDK reports at runtime that it is missing, " +
        "tell the user it has to be set there, and do not ask them to paste it to you."
      : "A file the application loads holds `TRACEROOT_API_KEY`, and the load you add in step 3 " +
        "is what gets it to the SDK. Do not print it, grep for it or copy it anywhere else. If " +
        "the SDK reports at runtime that it is missing, that load is the first thing to check.";

  // Where "not at module scope" actually is, which differs by runtime: the
  // guard is a Python idiom with no Node counterpart.
  const runPath =
    service.language === "python"
      ? 'the entry point\'s `if __name__ == "__main__":` block'
      : "the function the entry point calls to start itself when it is run directly";
  // A Mastra service installs the Mastra exporter instead of the core SDK, so
  // step 3 has no `initialize()` in it to place.
  const mastra = sdk.package === MASTRA_SDK;

  const runMode = interactive
    ? [
        "You are running interactively. If something is genuinely ambiguous, ask the user.",
        // Setup starts its own agent in the service directory. An agent the
        // user opens starts wherever they opened it, and nothing below says
        // where its relative paths and commands are relative to.
        ...(service.path === "."
          ? []
          : [
              `Work from \`${service.path}\`, the service's directory under the repository root: every relative path and command in this task assumes you are standing there.`,
            ]),
      ].join(" ")
    : [
        "You are running non-interactively and cannot ask questions.",
        "If a step needs a decision you cannot make safely, stop and explain exactly what is needed.",
        "Do not guess.",
      ].join(" ");

  // What a service nothing identified ends in. Only an agent the user opened
  // can put a question to anyone: the launched one runs captured, where a
  // question reaches nobody, so it ends with the candidates in its report,
  // which setup quotes when the run stops without edits.
  const whenInDoubt = interactive
    ? "**stop and ask**. List the candidate paths you found and have the user pick exactly one,\nthen state the single strongest piece of evidence before going further."
    : "**stop and report**. Edit nothing, and list the candidate paths you found in the `notes` of\nyour report (step 8), each with the single strongest piece of evidence for it.";

  // No command for a missing skill. `traceroot skills install` is not on the
  // launched agent's allow-list, is not on PATH under npx, fails without
  // `--agent` when there is no terminal, and installs beside the working
  // directory rather than where setup put the skill.
  //
  // And no stop either. The task is self-contained, which is why setup warns
  // and continues when its own install of the skill fails: a missing skill
  // degrades the run rather than ending it, and the API it needs is in step 3.
  const missingSkill = interactive
    ? "If it is missing, do not try to\ninstall it: tell the user and carry on with the API written out in step 3."
    : "If it is missing, do not try to\ninstall it: say so in your report and carry on with the API written out in step 3.";

  // Loading the file from the shell is something the launched agent's sandbox
  // refuses. An agent the user opens may be allowed to, and loading in-process
  // is still the better answer.
  const shellLoad = interactive
    ? "Do not do this in your shell instead, with `set -a`, `. file` or `$(...)`. Loading in-process\nis the better answer:"
    : "Your shell cannot do this for you — `set -a`, `. file`, `$(...)` and multi-part pipelines are\nall refused by your own sandbox, and trying them costs minutes. Loading in-process is also the\nbetter answer:";

  // A bare command, never a shell that loads an env file first.
  //
  // The obvious `set -a && . ../.env && set +a && python main.py` is refused
  // by the agent's own sandbox before it reaches a shell: `set -a` mutates
  // shell options, `. file` evaluates arbitrary code, `$(...)` is command
  // substitution, and a multi-part pipeline needs separate approval. Every
  // spelling of it is blocked, in a different way each time. Suggesting any of
  // them is suggesting a wall.
  // Relative to the service, not absolute.
  //
  // The agent's working directory is the service, and an absolute interpreter
  // path routinely contains spaces and parentheses — a repository under
  // `~/Documents/My Project (2026)/` produces a command the agent has to quote
  // correctly on the first try. Watching it fail: an absolute quoted form, then
  // a backslash-escaped form, then a `pwd` to orient itself, then the relative
  // form that worked. Four attempts to run one program.
  //
  // `relative()` gives `../.venv/bin/python` from `<root>/svc`, which has no
  // quoting hazard at all. Absolute is kept only when the interpreter lives
  // outside the tree, where a relative path would be worse.
  const runLine = serviceRunLine(service, input.root, python);
  // A server is run differently, and only the run and "done" text says so: a
  // short-lived script's task is exactly what it was.
  const server = servesRequests(service.framework);

  const serviceFacts = bullet([
    `path: \`${service.path}\``,
    `language: ${service.language}`,
    `framework: ${service.framework ?? "none detected"}`,
    `entry point: ${service.entryPoint ?? "not detected — find it before editing"}`,
    `package manager: ${service.packageManager ?? "unknown"}`,
    `detected from: ${service.evidence.join("; ")}`,
    // How to run it, worked out before the agent starts. Left to itself, an
    // agent gets from "the code is instrumented" to "the code has run once" via
    // `pwd`, `cd`, `export`, a hand-written dotenv parser and several failed
    // invocations, because the application's own credentials live in a file
    // nothing has mentioned to it.
    //
    // The whole command, not a template. A `<entry point>` placeholder is a
    // hole in the one fact that exists to save the agent from looking things
    // up, and it fills that hole by reading the directory and running the
    // application once to see if it guessed right.
    `run it with: \`${runLine}\` — the whole command, worked out before you started.${server ? " It starts a server, which does not exit on its own: step 6 gives the one command to run instead, which starts it, sends it one request and stops it." : ""} If it fails, read the error and adapt; do not go looking for the entry point, the interpreter or the env file first.`,
  ]);

  const existing =
    input.existingInstrumentation.length > 0
      ? [
          "",
          "## traceroot is already partly present",
          "",
          "The following signals were found before you started:",
          "",
          bullet(input.existingInstrumentation),
          "",
          "Extend what exists. Do not add a second initialization, a second exporter, or duplicate spans.",
        ].join("\n")
      : "";

  // What step 6 asks of a server instead of one run. Its trace starts in a
  // request handler, so starting it is not enough: something has to send it a
  // request and then stop it, and `exerciseServerCommand` says why that is one
  // command.
  const serverRun = `Instrumenting the code does not emit anything; a **request** does. The framework detected here,
${service.framework}, runs a server: it keeps running until it is stopped, and the outermost span is on a
request handler, which runs only when a request arrives. So start it, send it **one** request to a
route the outermost span wraps, wait a few seconds for the SDK to export, then stop it.

Do all of that in one command, so nothing is left running when it ends. Run this as one line, with
\`url\` set to the port the server listens on and a route the outermost span wraps, and with the
method and body that route expects if a plain \`GET\` is not it:

\`\`\`bash
${exerciseServerCommand(service, runLine)}
\`\`\`

${
  service.language === "python"
    ? `If \`${runLine}\` does not start the server by itself — an entry point that only defines the
app, say — put the command the project starts it with in \`cmd\` instead, through the same
interpreter: \`[sys.executable, "-m", "uvicorn", "main:app"]\` or
\`[sys.executable, "manage.py", "runserver"]\`.`
    : `If \`${runLine}\` does not start the server by itself — an entry point that only defines the
app, say, or a framework with its own command such as \`next dev\` — put the command the project
starts it with in its place, such as \`"npm run dev"\`.`
}

If your shell tool takes a time limit, give this command two minutes: the request runs the real
application, model calls included. It prints the request's status, and exits 0 only when that
status is a success. Whatever the server prints as it is stopped, such as a \`KeyboardInterrupt\`,
is the stop and not a failure. If the application exits on its own before it answers, it was not a
server after all: that run is the one this step asks for. The command then prints the application's
exit code instead of a status and exits 0 only if that code is 0, so done means it exited 0.

The project's test suite is not a way to send that request: it runs with traceroot switched off, and
the trace \`traceroot setup\` looks for is the one the application sends when it serves a request.`;

  // One run each, and the credentials-absent pass is deliberately absent.
  //
  // Asking the agent to prove the app survives without the key makes it run the
  // application many times over, stripping the key several different ways
  // (`env -u`, an empty assignment, `os.environ.pop`, a dotenv wrapper) because
  // there is no one obvious way to unset it. Each run is a full pass through
  // the user's application, and nothing records what it finds.
  //
  // The suite runs with `TRACEROOT_ENABLED=false`, said in the command itself
  // rather than left to a sentence elsewhere. A plain `pytest` in the agent's
  // environment, or under an entry point that loads its `.env` at module scope,
  // has a key within reach, and `observe` starts the SDK on its own in every
  // test that reaches an instrumented function. A real project's suite landed
  // in the user's project that way, seconds after the application's own trace
  // — which is the only trace this step is for, and the one setup looks for.
  const disabled = "TRACEROOT_ENABLED=false";
  const fromTheApp =
    "2. Exercise the instrumented path once with traceroot enabled, by running the application itself as step 6 says, so at least one trace is actually emitted. The trace `traceroot setup` looks for is the application's own; the tests are not a way to produce it.";
  const verifySteps =
    verifyCommand !== null
      ? [
          `1. Run \`${disabled} ${verifyCommand}\` once and confirm it passes. The variable switches the SDK off, so the suite sends no traces of its own into the user's project.`,
          fromTheApp,
        ].join("\n")
      : [
          `1. No test command was detected. Find the project's own check (its test script, a health command, or a smoke script) and run it once, with \`${disabled}\` in front of it so it sends no traces of its own.`,
          fromTheApp,
        ].join("\n");

  return `# Instrument this service with traceroot

${runMode}

## Scope — read this first

${
  service.agentMustIdentify
    ? `You are instrumenting **exactly one** service, in **${service.language}**. No dependency
manifest identified it, so finding it is your first job.

${serviceFacts}

Determine the target from concrete signals — a dependency manifest, an entry point, an application
that actually runs. **Do not infer from loose hints**: a stray script, a file extension or a mention
in a README is not evidence. If exactly one candidate is unambiguous, proceed with it. In every
other case — several candidates, none, or any doubt about which application the user meant —
${whenInDoubt}

Do not instrument more than one service or language in this run.`
    : `You are instrumenting **exactly one** service. It has already been chosen:

${serviceFacts}

Do not instrument any other service, directory or language in this run, even if the repository
contains more than one. If what you find on disk contradicts the facts above, stop and say so
rather than switching targets.`
}
${existing}

## Hard rules

${bullet([
  "Tracing is additive. Do not change business logic, and do not refactor unrelated code.",
  // Two kinds of minimalism, now kept apart on purpose. Changing little of
  // somebody's repository is worth asking for; emitting one span for a whole
  // agent run is not. This rule's old ending — "the minimum wiring", read
  // beside a step headed "add manual spans only where auto-instrumentation
  // cannot reach" — granted both, and with no coverage standard stated
  // anywhere the narrowest reading wins: one span on the agent entrypoint of an
  // application that runs its own tool loop, where the published example of
  // that same shape carries seven, with no tool spans, no session attributes
  // and a trace holding nothing to open. So this rule now says what it bounds,
  // and step 4 states the coverage — which is a branch, not a number: an
  // application whose framework runs the loop is correct at one span, and the
  // published examples of that shape have exactly one.
  "Touch the fewest files that can work: the dependency manifest, the application entry point, " +
    "and the files holding the functions step 4 asks you to cover. That bounds how much of the " +
    "repository you change, not how much of the run the trace covers. A decorator on a function " +
    "that is already there changes no behaviour; a refactor, a new module or a wrapper written " +
    "to host a span does, and none of those are wanted.",
  `Install exactly \`${sdk.package}\` version \`${sdk.version}\` — pin it. Do not install "latest" and do not upgrade unrelated dependencies.`,
  "Do not hand-write a span around anything the integrations you enable already instrument. How " +
    "much that is depends on which kind they are: a model provider's integration covers the calls " +
    "to that provider and nothing about the structure around them, while an agent framework's " +
    "also covers the tool calls and the loop that makes them. Step 4 says how to tell, and what " +
    "is left for you either way.",
  interactive ? handedOverKey : whereTheKeyIs,
  "Never print, log, echo or hardcode an API key.",
  "Do not write the key into any file — not source, not config, not a `.env`. You never write it " +
    "anywhere, so you never need to check what is tracked or gitignored.",
  "The application must keep working when `TRACEROOT_API_KEY` is absent. Write it that way and " +
    "move on: **do not run the application with the key unset to check.** Not with `env -u`, not " +
    "with an empty assignment, not by popping it in a wrapper script. That pass is not part of " +
    "this task, and each attempt is another full run of somebody's application.",
  "Flush once before a short-lived script or CLI exits, or before a serverless handler returns. " +
    "For a long-running server, flush after requests drain in its existing graceful shutdown hook. " +
    "Preserve its exit behavior and avoid adding signal handlers or flushing on every request. " +
    "An export failure must preserve the application's result.",
  "Do not read other services in this repository to copy their instrumentation. They may be " +
    "instrumented against a different SDK version, or wrongly. The skill and the installed " +
    "package are the reference.",
  "Do not delegate any of this to a subagent. A subagent gets the same file access you have, so " +
    "it cannot read anything you cannot — it only takes minutes to find that out.",
  "The API you need is written out in step 3. Do not introspect the package to confirm it, and " +
    "do not go looking for the SDK's source tree — it is normally outside the directories you can " +
    "read. If an import fails when you run the app, read the error and fix it then; that is the " +
    "moment a wrong assumption actually costs something.",
  // Setup's own launch is what set these. An agent the user opens runs under
  // the user's own settings, which this task knows nothing about.
  ...(interactive
    ? []
    : [
        "Your permissions are already set for this task: edits are accepted and the commands named " +
          "here are allowed. Do not read `.claude/settings.json`, `.claude/settings.local.json` or " +
          "`.claude/hooks/` to work out what you may run, and do not probe with throwaway commands. " +
          "If a command is genuinely refused, name it in your report and carry on with what you can do.",
      ]),
  "Do not create additional files for this setup run. The traceroot skill directory and the " +
    "task file were installed by `traceroot setup` on purpose — leave them alone. Do not add " +
    "your own scratch files, notes or task directories.",
])}

## Steps

### 1. Read the traceroot skill

\`${skillPath}/SKILL.md\` is installed and is the source of truth for SDK APIs, initialization
order and framework integrations. Read it before writing code. ${missingSkill}

Read it for **steps 4 and 5** — install and initialize, then spans. Its steps 1-3 (check the API
key, analyse the repository, confirm which service) were done by \`traceroot setup\` before you
started and their answers are the facts above. Do not redo them and do not put them on a
checklist. Its step 6, verify, does not apply here either: steps 6 and 7 of this task replace it,
and step 7 says why this run does not confirm the trace itself.

One question inside them was not answered for you: setup does not know whether this application
has a user or a session concept, so the table in the skill's analyse step is still yours to read
and apply. Step 4 says where its answer goes.

### 2. Install the SDK

Run it **once**. Its own output is the confirmation — do not follow it with \`pip show\`, an import
check, or a listing of \`site-packages\`. If it failed you will see that in the output; if it
succeeded, so is everything downstream.

Run:

\`\`\`bash
${installCommand(sdk, service, service.language, python)}
\`\`\`
${
  service.language === "python" && python !== null
    ? `
This is the interpreter this service runs on, found before you started. Use it for the install
above **and** for every command that runs the application — \`"${python}" main.py\`, not \`python3
main.py\`. A package installed into one interpreter is invisible to another.`
    : service.language === "python"
      ? `
No virtualenv was found for this service. If that command fails with
\`externally-managed-environment\`, the system Python is marked read-only by the OS (PEP 668) and
the fix is a virtualenv, not a flag to force past it:

\`\`\`bash
python3 -m venv .venv && ${FALLBACK_INTERPRETER} -m pip install ${sdk.package}==${sdk.version}
\`\`\`

Then run the application with \`${FALLBACK_INTERPRETER}\` throughout.`
      : mastra
        ? `
\`Observability\` in step 3 comes from \`${MASTRA_OBSERVABILITY}\`, which \`${MASTRA_SDK}\` needs
installed beside it. If \`package.json\` does not list it yet, add it with
\`${mastraObservabilityInstall(service)}\`; if it does, leave its version alone.`
        : ""
}

### 3. ${mastra ? "Add the exporter to the application's Mastra instance" : "Initialize on the path that runs the application"}

${
  mastra
    ? mastraInitialization(service, sdk, envFiles)
    : `In the entry point of the service at \`${service.path}\`, put the credential load and
\`initialize()\` where they run when the application is **run**, and not at module scope. Here
that place is ${runPath}.

Module scope runs on import, and a project's test suite imports its entry point. A module that
loads the credential and initializes on import makes every test that touches an instrumented
function export a trace of its own, each one indistinguishable from the application's and
impossible to tell apart afterwards.

The order that matters is not the import order. \`initialize()\` has to run before the first model
call and before the first instrumented function runs: \`observe\` starts the SDK itself when nothing
else has, and a second \`initialize()\` after that is skipped with a warning, so the integrations
you named would never be applied. Auto-instrumentation patches the provider library's own methods,
which works whether or not that library has already been imported — so leave its imports where
they are.

${initSnippet(service, sdk, envFiles)}

${
  service.language === "python"
    ? `Two shapes cannot do this. A module another process imports in order to run it — uvicorn,
gunicorn, a queue worker — has no such place to put it, so initialize where the framework starts
up instead. And an application that needs its own credentials while it is still being imported — a
client constructed at module scope — has to keep the load there.`
    : `Two shapes cannot do this. A module another process imports in order to run it — a server
started by a process manager, a queue worker — has no such place to put it, so initialize where the
framework starts up instead. And an application that needs its own credentials while it is still
being imported — a client constructed at module scope — has to keep the load there.`
}

Whatever the shape, the run path does not on its own keep the project's tests from exporting.
\`observe\` starts the SDK by itself whenever \`TRACEROOT_API_KEY\` is in the environment, and the key
can get there without the entry point's help — your own environment, a shell export, a \`.env\`
loaded at import by code that was there before you. What keeps a test run out of the user's project
is \`TRACEROOT_ENABLED=false\` on the command that runs it, which is how step 5 runs the suite.

${
  service.language === "python"
    ? `None of this belongs in the project's test configuration — not a \`conftest.py\`, not a fixture, not
a \`pytest.ini\`. Those are the user's files, and the variable on the command line does the job
without touching them.`
    : `None of this belongs in the project's test configuration — not a test setup file, not a fixture,
not the test runner's config. Those are the user's files, and the variable on the command line does
the job without touching them.`
}

${
  service.language === "python"
    ? `That is the whole API you need: \`initialize\`, \`observe\`, \`using_attributes\`, \`flush\`.

\`Integration\` members, verified against \`${sdk.package}==${sdk.version}\`:

\`\`\`
OPENAI  ANTHROPIC  LANGCHAIN  GOOGLE_GENAI  CREWAI  OPENAI_AGENTS  CLAUDE_AGENT_SDK
LLAMA_INDEX  AUTOGEN  AGNO  GROQ  DSPY  GOOGLE_ADK  MISTRAL  PYDANTIC_AI  BEDROCK
AGENT_FRAMEWORK
\`\`\`

Gemini is \`GOOGLE_GENAI\` and Bedrock is \`BEDROCK\`, which are the two people guess wrong.
Nothing above needs verifying before you write it. If an import fails when you run the app, read
the error and fix it then.`
    : typescriptApi()
}`
}

### 4. ${mastra ? "Leave the spans to Mastra, and add the user and session" : "Cover this application's boundaries with spans"}

${
  mastra
    ? mastraSpans()
    : `A trace is read as a tree, so there has to be a tree. This step fails in both directions: a whole
run that arrives as one span names no tool, times nothing separately and gives a failure inside it
no location — while a span wrapped around work something else already traces reports one call as
two, and afterwards cannot be told from real nesting.

So cover every boundary that nothing else covers:

- **One outermost span around a single logical run** — the request handler, the agent entrypoint,
  the \`main()\` of a script — so everything else nests inside it and the trace has a root worth
  opening. This one is never in doubt.
- **User and session attributes, always.** Attach them once, around that outermost span, and not
  inside each tool. The table in the skill's analyse step is for deciding what the values are, not
  whether to attach them: a one-span trace carries them too.
- **One span per model call.** The integrations you enabled in step 3 already emit these for the
  provider calls they cover, so ordinarily you write none here. Write one by hand only for a model
  call those integrations do not reach.
- **One span per tool this application's own code calls.** Where it runs its own tool loop — reads
  the tool calls out of the model's reply and dispatches to its own functions — nothing else can
  see those calls, so each tool function gets a span, and so does the step that dispatches between
  them.
- **No span on a tool a framework calls for you.** Where the tools are only registered — passed in
  a \`tools=[…]\` list, or declared with the framework's own decorator — and nothing in this
  repository calls them itself, that framework's integration already emits a span per tool
  execution. Decorating them there produces two spans for one call.
- **One span per external call that nothing else instruments** — an outbound HTTP request, a
  database query, a queue publish the run makes on its own.

**Which of the two tool cases you are in is decided by one question: does a line in this repository
call the tool function?** If it does, this application owns the loop and its tools are yours to
cover. If the only mention of the function is its registration, the framework owns the loop and
they are not. **If you cannot tell, leave the tools undecorated** — add the outermost span and the
attributes, and stop there. A span you left out reads as an absence in the trace, which is
recoverable; a doubled span misreports what the application did.

Spans go on boundaries, not on lines. Helpers, pure functions, parsers, formatters and loop bodies
get none however many of them there are: the reference's "What to instrument" section is the
limit, and a span nobody would go looking for is cost without signal. Give each one a name a
reader would recognise and the \`type\` the skill documents for it — a run or an agent step is
\`agent\`, a tool is \`tool\`, anything else is \`span\`.

Then read back what you added. One span and the attributes is the whole job for an application
whose framework runs the loop; it is not, for one that runs its own, where every tool your code
calls belongs in the trace.`
}

### 5. Verify the application still works

${verifySteps}

Do this **after** the code is instrumented. Do not run the application first for a "before"
baseline — it is a full pass through somebody's application and setup records nothing from it. If
the app is already broken, step 6 will tell you and you can say so then.

If any of these fails, fix it before continuing. Do not report success with a failing check.

### 6. Run it once, so a trace actually exists
${
  envFile !== null
    ? `
The application may need credentials of its own to run — an LLM API key, a database URL — and
should not depend on your environment happening to hold them. These env files exist near this
service:

${bullet(envFiles.map((file) => `\`${file}\``))}

Load them **from inside the entry point**, resolved against that file rather than against the
directory the app happens to be started from:

${
  service.language === "python"
    ? `\`\`\`python
from pathlib import Path
from dotenv import load_dotenv

if __name__ == "__main__":
    ${loadDotenvCall(envFile, service.entryPoint)}   # beside initialize(), as in step 3
\`\`\``
    : mastra
      ? `\`\`\`typescript
import { config } from "dotenv";

${loadDotenvCallTs(envFile, null)};   // before the Mastra instance is constructed, as in step 3
\`\`\`

A CommonJS file has no \`import.meta.url\`; there the same path is \`join(__dirname, "...")\`.`
      : `\`\`\`typescript
import { config } from "dotenv";

async function main() {
  ${loadDotenvCallTs(envFile, service.entryPoint)};   // beside initialize(), as in step 3
}
\`\`\`

A CommonJS entry point has no \`import.meta.url\`; there the same path is \`join(__dirname, "...")\`.`
}${
  service.entryPoint === null
    ? `

That path is a placeholder: setup could not identify the entry point, so it cannot measure the
path for you. Replace it with the path from the file you add the load to, out to \`${envFile}\`.
The files listed above are named relative to the directory you are standing in; the load is
relative to the file it sits in. A load that resolves to nothing raises nothing — the application
starts and emits no trace.
`
    : ""
}

${
  credentialEnvFile === null
    ? ""
    : `\`traceroot setup\` wrote \`TRACEROOT_API_KEY\` into \`${credentialEnvFile}\`, so that load is also
how the key reaches the SDK — in this run, and in every run after it.

`
}${shellLoad} it is what makes the application runnable by a human afterwards, which a shell
incantation in your scrollback does not. Add the dotenv package to the manifest if you import it.
Never print, echo or cat the contents of these files.
`
    : ""
}
${
  server
    ? serverRun
    : `Instrumenting the code does not emit anything; **running** it does. Execute the application, or the
narrowest thing that exercises an instrumented path — an entry point that calls it, one function
call with the real client — so the SDK sends a trace before you finish. The project's test suite is
not one of those things: it runs with traceroot switched off, and the trace \`traceroot setup\` looks
for is the one the application sends when it runs.`
}

Do not skip this because a check in the previous step passed. A check that never touches an
instrumented path proves the app still works and proves nothing about tracing. If nothing here
runs the code, setup has nothing to verify and the run ends without a trace.

### 7. Definition of done

Done means the code is instrumented and ${server ? "the one request in step 6 **succeeded**" : "the application has **run once, successfully**"}. Stop there.

**There is no confirmation line to wait for.** The SDK does not announce the trace it sent — no
trace id, no URL, nothing on stdout or stderr — so a run that exported a trace looks exactly like
a run that exported nothing. Do not read that silence as a failure, do not add code to break it,
and do not run the application again to go looking: a second run tells you nothing the first did
not, and it is another full pass through somebody's application, with whatever that spends and
whatever it writes.

**Confirming the trace is not your job.** \`traceroot setup\` polls the API for it in the stage
after this one and fails the run if nothing arrives, so there is nothing you can add here and no
way for a missing trace to pass unnoticed. Do not query the API yourself — not with
\`traceroot traces list\`, not with \`traceroot traces get\`, not with curl.

If the application itself printed a trace id or a URL, pass it along below. Ordinarily it will not
have, so \`trace_id\` is null — that is the normal answer, not a failure and not a trace missed.

### 8. Report back

End your final message with a fenced block in exactly this form:

\`\`\`${COMPLETION_FENCE}
{
  "files_changed": ["path/one", "path/two"],
  "sdk_version": "${sdk.version}",
  "service": "${service.path}",
  "trace_id": "the trace id you observed, or null",
  "tests_passed": true,
  "notes": "anything the user should know"
}
\`\`\`

Then, in prose: what you changed, how to run the app, and anything you could not complete.
`;
}

/** What the agent claimed, when it emitted a parseable completion block. */
export interface ParsedCompletion {
  /** Null when the block names no files: see {@link asFileList}. */
  filesChanged: string[] | null;
  sdkVersion: string | null;
  traceId: string | null;
  notes: string | null;
}

/**
 * The files the agent says it changed, or null when it did not say.
 *
 * Only an explicit empty list says nothing changed. A missing key, a string, or
 * a list with no paths in it names no files, and reading that as "nothing" is
 * what fails a run that worked: outside git there is no diff to disagree.
 */
function asFileList(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const files = value.filter((v): v is string => typeof v === "string");
  return files.length === 0 && value.length > 0 ? null : files;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * Extracts the agent's completion block from its output.
 *
 * Deliberately lenient. Parsing agent prose is fragile, so a missing or
 * malformed block yields `null` and the run continues: the CLI establishes
 * every fact that matters (files changed, tests passing, trace arrived) by
 * observation rather than by report.
 *
 * One claim is acted on, and only in the direction that cannot invent success.
 * An agent reporting `files_changed: []` fails the instrument stage, because a
 * run that edited nothing instrumented nothing — and a sandboxed agent that was
 * stopped from editing says exactly that and still exits 0. The stage requires
 * the worktree to agree before it fails, so a dropped or malformed block is
 * still nobody's failure.
 */
export function parseCompletion(output: string): ParsedCompletion | null {
  const fence = /```(?:json)?[ \t]*traceroot-setup-result[ \t]*\r?\n([\s\S]*?)```/g;
  // Take the last block: an agent that retries prints its final answer last.
  let raw: string | null = null;
  for (const match of output.matchAll(fence)) {
    raw = match[1] ?? null;
  }
  if (raw === null) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  return {
    filesChanged: asFileList(obj.files_changed),
    sdkVersion: asStringOrNull(obj.sdk_version),
    traceId: asStringOrNull(obj.trace_id),
    notes: asStringOrNull(obj.notes),
  };
}

/**
 * What an agent's output says after the task it echoed, or all of it when the
 * task is not in it verbatim.
 *
 * `codex exec` prints the prompt it was given before its reply, and the task's
 * report template is itself a valid completion block. Parsed whole, a reply
 * without a block read as the template's placeholders.
 */
export function afterEchoedTask(output: string, task: string): string {
  const at = output.lastIndexOf(task);
  return at === -1 ? output : output.slice(at + task.length);
}

/**
 * Instructions for adding the SDK by hand.
 *
 * The third route exists because "run an agent over my code" and "write me a
 * prompt" are both answers to a question some people simply want to answer
 * themselves. Making that a first-class choice rather than an undocumented flag
 * is the difference between a tool that respects the user and one that assumes.
 */
export function manualInstructions(input: {
  service: DetectedService;
  sdk: ResolvedSdk;
  skillPath: string;
  /** The list the agent's task is given; the snippet loads its head. */
  envFiles: readonly string[];
  /** The interpreter the service runs on, when one was found. */
  pythonInterpreter: string | null;
}): string {
  const { service, sdk, skillPath, envFiles } = input;
  // The project's own command when there is one, so the line can be copied.
  const testRun = `TRACEROOT_ENABLED=false ${service.testCommand ?? "<your test command>"}`;
  // The agent's snippet, unfenced for a terminal, so the two cannot drift
  // apart. This one used to leave out the env-file load, so an application
  // changed exactly as shown started without its key and sent nothing. Only
  // the code between the fences: the sentence after them is the task's prose,
  // and indented here it would read as a line of the program.
  const snippet = initSnippet(service, sdk, envFiles).split("\n");
  const init = snippet.slice(1, snippet.lastIndexOf("```"));
  const mastra = sdk.package === MASTRA_SDK;
  // The package that load imports. Neither SDK depends on it.
  const dotenv =
    envFiles.length === 0 ? null : service.language === "python" ? "python-dotenv" : "dotenv";
  const install = installCommand(sdk, service, service.language, input.pythonInterpreter);
  // Named beside the load, as the agent's task does: that load anchors on
  // `import.meta.url`, which a CommonJS entry point does not have, and which
  // module system the entry point uses is not something detection establishes.
  const commonJs =
    dotenv === "dotenv"
      ? [
          "",
          "     A CommonJS module has no import.meta.url. There, require() the",
          '     packages and give the same path as join(__dirname, "...").',
        ]
      : [];
  // The agent is told to pick the integration; someone copying the block is
  // not, and detection does not establish which provider the service calls.
  const python =
    service.language === "python"
      ? [
          "",
          "     Anthropic stands in for your provider: import and name the library",
          "     your application calls. A short-lived script also calls",
          "     traceroot.flush() before it exits.",
        ]
      : [];
  // The same for Node, plus what leaving `instrumentModules` out would do,
  // since that is the line someone copying this would trim. Mastra has no
  // provider to name: the exporter goes on the application's own instance, in
  // a file setup cannot name, which is why its load path is a placeholder.
  const node =
    service.language === "python"
      ? []
      : mastra
        ? [
            "",
            ...(envFiles[0] === undefined
              ? []
              : [`     Replace the placeholder with the path from that file to ${envFiles[0]}.`]),
            "     If the constructor already has an observability option, add the",
            "     exporter to the exporters of the config it has, not a second config.",
          ]
        : [
            "",
            "     OpenAI stands in for your provider: import the library your",
            "     application calls and name it in instrumentModules. Leave",
            "     instrumentModules out and initialize() instruments only modules",
            "     loaded with require() (CommonJS), so an ES module gets no model spans.",
            `     Before a short-lived script exits, use ${tsFlush}.`,
          ];

  return [
    `Add traceroot to ${service.path} by hand:`,
    "",
    dotenv === null
      ? "  1. Install the SDK, pinned:"
      : `  1. Install the SDK, pinned, and ${dotenv} for the load in step 2:`,
    `       ${dotenv === null ? install : `${install} ${dotenv}`}`,
    ...(mastra
      ? [
          `     Add ${MASTRA_OBSERVABILITY} too if package.json does not list it yet:`,
          `       ${mastraObservabilityInstall(service)}`,
        ]
      : []),
    "",
    ...(mastra
      ? [
          "  2. Add the exporter to the Mastra instance your application constructs.",
          dotenv === null
            ? "     TraceRootExporter reads TRACEROOT_API_KEY when it is constructed:"
            : "     TraceRootExporter reads TRACEROOT_API_KEY when it is constructed, so",
          ...(dotenv === null ? [] : ["     load the env file before that line:"]),
        ]
      : [
          `  2. Initialize it on the path that runs ${service.entryPoint ?? "your entry point"},`,
          service.language === "python"
            ? '     under its if __name__ == "__main__": guard rather than at module scope.'
            : "     inside the function it calls to start itself rather than at module scope.",
          "     Module scope runs on import, and your test suite imports your entry",
          "     point, so initializing there starts the SDK in every test:",
        ]),
    "",
    ...init.map((line) => (line === "" ? "" : `       ${line}`)),
    ...commonJs,
    ...python,
    ...node,
    "",
    "  3. Run your tests with traceroot switched off. The SDK starts itself",
    "     whenever TRACEROOT_API_KEY is set, guard or no guard, so a plain run",
    "     sends every test's trace to your project:",
    `       ${testRun}`,
    "",
    "  4. Read the skill for framework-specific integrations and manual spans:",
    `       ${skillPath}/SKILL.md`,
    "",
    "  5. Run your application once so it emits a trace, then:",
    `       ${setupCommand()} --resume`,
  ].join("\n");
}
