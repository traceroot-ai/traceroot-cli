/**
 * Where each registry tool surfaces in the CLI. EVERY tool must have an entry —
 * tests/registry/naming.test.ts fails the build for an unplaced tool. Placing a
 * brand-new endpoint is one line here; no handler code.
 *
 * Declaration order is meaningful: groups and subcommands register in this order,
 * which fixes `--help` ordering.
 */
export type Placement =
  | {
      kind: "command";
      /** [top-level name], [group, subcommand], or [group, subgroup, subcommand].
       * Every segment but the last is a group and needs a GROUPS entry under its
       * space-joined path. Positional arguments are derived by the factory from
       * the tool's path template ({placeholders}), so they are never declared here. */
      path: [string] | [string, string] | [string, string, string];
    }
  | {
      /** Dispatched by another command's enhancer; never gets its own command. */
      kind: "companion";
      /** Tool names of the command placements allowed to dispatch it. */
      of: string[];
      note: string;
    }
  | {
      /** Deliberately no CLI surface. */
      kind: "internal";
      note: string;
    };

export const PLACEMENTS: Record<string, Placement> = {
  list_traces: { kind: "command", path: ["traces", "list"] },
  get_trace: { kind: "command", path: ["traces", "get"] },
  export_trace: { kind: "command", path: ["traces", "export"] },
  list_trace_filter_values: {
    kind: "internal",
    note: "deliberately no CLI surface: per-field trace filtering belongs to the SQL query surface",
  },
  list_labels: { kind: "internal", note: "Not surfaced in the CLI yet." },
  list_detectors: { kind: "command", path: ["detectors", "list"] },
  get_detector: { kind: "command", path: ["detectors", "get"] },
  list_findings: { kind: "command", path: ["findings", "list"] },
  get_finding: { kind: "command", path: ["findings", "get"] },
  get_finding_by_trace: {
    kind: "companion",
    of: ["get_finding", "get_trace", "export_trace"],
    note: "reached via 'findings get --trace' and the best-effort finding lookups in 'traces get'/'traces export'",
  },
  list_sessions: {
    kind: "internal",
    note: "deliberately no CLI surface: session reading belongs to the SQL query surface",
  },
  get_session: {
    kind: "internal",
    note: "deliberately no CLI surface: session reading belongs to the SQL query surface",
  },
  whoami: {
    kind: "internal",
    note: "served by 'status', 'login', and 'doctor'; deliberately no standalone command",
  },
  list_alerts: { kind: "command", path: ["alerts", "list"] },
  get_alert: { kind: "command", path: ["alerts", "get"] },
  create_alert: { kind: "command", path: ["alerts", "create"] },
  update_alert: { kind: "command", path: ["alerts", "update"] },
  set_alert_status: { kind: "command", path: ["alerts", "status"] },
  delete_alert: { kind: "command", path: ["alerts", "delete"] },
  list_dashboards: { kind: "command", path: ["dashboards", "list"] },
  get_dashboard: { kind: "command", path: ["dashboards", "get"] },
  create_dashboard: { kind: "command", path: ["dashboards", "create"] },
  update_dashboard: { kind: "command", path: ["dashboards", "update"] },
  delete_dashboard: { kind: "command", path: ["dashboards", "delete"] },
  list_workspaces: { kind: "command", path: ["workspaces", "list"] },
  list_projects: { kind: "command", path: ["projects", "list"] },
  create_workspace: { kind: "command", path: ["workspaces", "create"] },
  update_workspace: { kind: "command", path: ["workspaces", "update"] },
  delete_workspace: { kind: "command", path: ["workspaces", "delete"] },
  create_project: { kind: "command", path: ["projects", "create"] },
  update_project: { kind: "command", path: ["projects", "update"] },
  delete_project: { kind: "command", path: ["projects", "delete"] },
  create_detector: { kind: "command", path: ["detectors", "create"] },
  update_detector: { kind: "command", path: ["detectors", "update"] },
  delete_detector: { kind: "command", path: ["detectors", "delete"] },
  get_widget: { kind: "command", path: ["widgets", "get"] },
  get_widget_data: { kind: "command", path: ["widgets", "data"] },
  create_widget: { kind: "command", path: ["widgets", "create"] },
  update_widget: { kind: "command", path: ["widgets", "update"] },
  delete_widget: { kind: "command", path: ["widgets", "delete"] },
  run_sql: { kind: "command", path: ["sql"] },
  get_sql_schema: { kind: "command", path: ["sql", "schema"] },
  get_dashboard_data: {
    kind: "internal",
    note: "deliberately no CLI surface: a whole dashboard's data is read in the web app",
  },
  run_widget_query: {
    kind: "internal",
    note: "no CLI surface yet: a widget's own query belongs with the dashboards commands",
  },
  list_datasets: { kind: "command", path: ["datasets", "list"] },
  get_dataset: { kind: "command", path: ["datasets", "get"] },
  list_dataset_versions: { kind: "command", path: ["datasets", "versions", "list"] },
  get_dataset_version: { kind: "command", path: ["datasets", "versions", "get"] },
  create_test_case_from_trace: { kind: "command", path: ["datasets", "cases", "add"] },
  list_evaluations: { kind: "command", path: ["evals", "list"] },
  list_evaluation_runs: { kind: "command", path: ["evals", "runs", "list"] },
  get_evaluation_run: { kind: "command", path: ["evals", "runs", "get"] },
  list_signals: { kind: "command", path: ["signals", "list"] },
  get_signal: { kind: "command", path: ["signals", "get"] },
  set_signal_status: {
    kind: "internal",
    note: "no CLI surface until 'signals status' exists, so a signal is resolved or reopened in the web app; the one write exempt from being a command",
  },
  list_loops: { kind: "command", path: ["loops", "list"] },
  get_loop: { kind: "command", path: ["loops", "get"] },
  create_loop: { kind: "command", path: ["loops", "create"] },
  update_loop: { kind: "command", path: ["loops", "update"] },
  set_loop_status: { kind: "command", path: ["loops", "status"] },
  delete_loop: { kind: "command", path: ["loops", "delete"] },
  run_loop: { kind: "command", path: ["loops", "run"] },
  list_loop_runs: { kind: "command", path: ["loops", "runs", "list"] },
  get_loop_run: { kind: "command", path: ["loops", "runs", "get"] },
  list_loop_memory: { kind: "command", path: ["loops", "memory"] },
};

/**
 * Flags whose name differs from the field's kebab-case spelling, keyed by field.
 * Commander reads any flag that starts with `--no-` as switching another flag
 * off, so a field named `no_*` cannot keep its derived spelling; the factory
 * refuses to register one that has no entry here. The derived spelling is still
 * accepted as a hidden alias, so a flag guessed from the API field works too.
 */
export const FLAG_NAMES: Record<string, string> = {
  no_data_mode: "on-no-data",
  dry_run: "summary-only",
};

/**
 * Fields whose derived flag is refused rather than kept as an alias, because it would
 * mean something else: `--dry-run` previews a command, but a Loop's `dry_run` is a
 * setting, and the command that sets it still creates or edits the Loop.
 */
export const REFUSED_FLAGS: ReadonlySet<string> = new Set(["dry_run"]);

/**
 * Group commands in `--help` order, with the description each group shows.
 * A nested group is keyed by its space-joined path ("datasets versions"), and
 * must be listed after its parent so `--help` ordering follows declaration.
 */
export const GROUPS: Record<string, string> = {
  workspaces: "List and manage workspaces with a browser login",
  projects: "List and manage projects with a browser login",
  traces: "Work with traces",
  detectors: "Work with detectors",
  findings: "Work with detector findings",
  signals: "Work with signals: the recurring problems detector findings are grouped into",
  loops: "Work with Loops: scheduled agents that read your traces and record findings as signals",
  "loops runs": "Read a Loop's recorded runs",
  alerts: "Work with threshold alerts",
  dashboards: "Work with dashboards",
  widgets: "Work with dashboard widgets",
  sql: "Query your spans and traces with SQL",
  datasets: "Work with evaluation datasets",
  "datasets versions": "Work with a dataset's published versions",
  "datasets cases": "Work with a dataset's test cases",
  evals: "Work with evaluations",
  "evals runs": "Read evaluation runs recorded on traceroot",
};
