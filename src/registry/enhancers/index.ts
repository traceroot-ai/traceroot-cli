import { alertsGet } from "./alerts-get.js";
import { alertsList } from "./alerts-list.js";
import { dashboardsGet } from "./dashboards-get.js";
import { dashboardsList } from "./dashboards-list.js";
import { datasetVersionsGet } from "./dataset-versions-get.js";
import { datasetVersionsList } from "./dataset-versions-list.js";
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
  list_dashboards: dashboardsList,
  get_dashboard: dashboardsGet,
  list_workspaces: workspacesList,
  list_projects: projectsList,
  run_sql: sql,
  get_sql_schema: sqlSchema,
  list_datasets: datasetsList,
  get_dataset: datasetsGet,
  list_dataset_versions: datasetVersionsList,
  get_dataset_version: datasetVersionsGet,
  list_evaluations: evalsList,
  list_evaluation_runs: evalRunsList,
  get_evaluation_run: evalRunsGet,
};
