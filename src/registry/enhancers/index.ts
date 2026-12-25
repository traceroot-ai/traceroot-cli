import { alertsGet } from "./alerts-get.js";
import { alertsList } from "./alerts-list.js";
import { dashboardsGet } from "./dashboards-get.js";
import { dashboardsList } from "./dashboards-list.js";
import { datasetVersionsGet } from "./dataset-versions-get.js";
import { datasetVersionsList } from "./dataset-versions-list.js";
import { datasetsCasesAdd } from "./datasets-cases-add.js";
import { datasetsGet } from "./datasets-get.js";
import { datasetsList } from "./datasets-list.js";
import { detectorsList } from "./detectors-list.js";
import { evalRunsGet } from "./eval-runs-get.js";
import { evalRunsList } from "./eval-runs-list.js";
import { evalsList } from "./evals-list.js";
import { findingsGet } from "./findings-get.js";
import { findingsList } from "./findings-list.js";
import { loopMemory } from "./loop-memory.js";
import { loopRunGet, loopRunsList } from "./loop-runs-list.js";
import { loopsGet } from "./loops-get.js";
import { loopsList } from "./loops-list.js";
import { loopCreate, loopDelete, loopRun, loopStatus, loopUpdate } from "./loops-write.js";
import { projectsList } from "./projects-list.js";
import { signalsGet } from "./signals-get.js";
import { signalsList } from "./signals-list.js";
import { sqlSchema } from "./sql-schema.js";
import { sql } from "./sql.js";
import { tracesExport } from "./traces-export.js";
import { tracesGet } from "./traces-get.js";
import { tracesList } from "./traces-list.js";
import type { Enhancer } from "./types.js";
import { workspacesList } from "./workspaces-list.js";

/** Per-tool presentation overrides, applied by the factory over the generated
 * defaults. Absence = fully generated command (the zero-code path). */
export const ENHANCERS: Partial<Record<string, Enhancer>> = {
  list_traces: tracesList,
  get_trace: tracesGet,
  export_trace: tracesExport,
  list_detectors: detectorsList,
  get_detector: {
    description: "Show a detector's prompt, sampling, trigger conditions and detection settings.",
  },
  create_detector: {
    description:
      "Create a detector or return the existing detector with that name. Standard templates provide default instructions. For a custom template, supply a prompt with --prompt or in the --from-file JSON. Requires a user login. Run traceroot login to sign in.",
  },
  update_detector: {
    description:
      "Edit a detector's settings. A supplied output schema or trigger list replaces the existing one.",
  },
  delete_detector: {
    description:
      "Permanently delete a detector and keep its existing findings. A reason is required.",
  },
  get_finding: findingsGet,
  list_findings: findingsList,
  list_signals: signalsList,
  get_signal: signalsGet,
  list_loops: loopsList,
  get_loop: loopsGet,
  create_loop: loopCreate,
  update_loop: loopUpdate,
  set_loop_status: loopStatus,
  delete_loop: loopDelete,
  run_loop: loopRun,
  list_loop_runs: loopRunsList,
  get_loop_run: loopRunGet,
  list_loop_memory: loopMemory,
  list_alerts: alertsList,
  get_alert: alertsGet,
  create_alert: {
    description:
      "Create a threshold alert. Each call creates a new alert, even with the same name.",
  },
  update_alert: {
    description:
      "Edit a threshold alert. Changing an evaluated field resets its state and clears any open page.",
  },
  set_alert_status: {
    description: "Pause or resume an alert. Resuming resets its evaluation state.",
  },
  delete_alert: {
    description: "Permanently delete an alert and discard any open page. A reason is required.",
  },
  list_dashboards: dashboardsList,
  get_dashboard: dashboardsGet,
  create_dashboard: {
    description:
      "Create a dashboard or return the existing dashboard with that name in this project. Requires a user login. Run traceroot login to sign in.",
  },
  update_dashboard: { description: "Rename a dashboard or change its description." },
  delete_dashboard: {
    description:
      "Permanently delete a dashboard and its widgets. A reason is required. The project must retain one dashboard.",
  },
  get_widget: {
    description:
      "Show a widget's saved definition. Find its ID with dashboards get. For query widgets, read results with widgets data. For trace feeds, use sql with a WHERE clause to filter by field.",
  },
  get_widget_data: {
    description:
      "Run a saved widget's query for the selected time window. Trace feeds return skipped. Use sql for field filters.",
  },
  create_widget: {
    description:
      "Add a metric chart or trace feed to a dashboard. Each call adds a new widget. Requires a user login. Run traceroot login to sign in.",
  },
  update_widget: {
    description:
      "Edit a widget's title, display settings or query. A supplied spec replaces the entire saved spec.",
  },
  delete_widget: {
    description: "Permanently remove a widget from its dashboard. A reason is required.",
  },
  list_workspaces: workspacesList,
  create_workspace: {
    description: "Create a workspace or return the one you already administer with that name.",
  },
  update_workspace: { description: "Rename a workspace you administer." },
  delete_workspace: {
    description:
      "Permanently delete a workspace and all its projects, keys and memberships. Requires admin access, the current name and a reason. You must retain one workspace.",
  },
  list_projects: projectsList,
  create_project: {
    description: "Create a project or return the existing project with that name in the workspace.",
  },
  update_project: {
    description: "Change a project's name or trace retention. Requires workspace admin access.",
  },
  delete_project: {
    description:
      "Delete a project and disable its API keys. Requires workspace admin access and a reason.",
  },
  run_sql: sql,
  get_sql_schema: sqlSchema,
  list_datasets: datasetsList,
  get_dataset: datasetsGet,
  list_dataset_versions: datasetVersionsList,
  get_dataset_version: datasetVersionsGet,
  create_test_case_from_trace: datasetsCasesAdd,
  list_evaluations: evalsList,
  list_evaluation_runs: evalRunsList,
  get_evaluation_run: evalRunsGet,
};
