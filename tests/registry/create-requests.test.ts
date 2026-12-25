import { afterEach, expect, it, vi } from "vitest";
import { buildProgram } from "../../src/cli.js";
import { createFakeFetch, jsonResponse } from "../helpers/fakeFetch.js";
import { StringSink } from "../helpers/stringSink.js";

afterEach(() => vi.unstubAllEnvs());

it.each([
  {
    group: "workspaces",
    flags: ["--name", "Engineering"],
    body: { name: "Engineering" },
  },
  {
    group: "projects",
    flags: ["--workspace-id", "w-1", "--name", "Checkout", "--trace-ttl-days", "30"],
    body: { workspace_id: "w-1", name: "Checkout", trace_ttl_days: 30 },
  },
  {
    group: "detectors",
    flags: [
      "--project-id",
      "p-1",
      "--name",
      "Failures",
      "--template",
      "failure",
      "--enabled",
      "false",
    ],
    body: { project_id: "p-1", name: "Failures", template: "failure", enabled: false },
  },
  {
    group: "dashboards",
    flags: ["--project-id", "p-1", "--name", "Overview", "--description", "Recent traces"],
    body: { project_id: "p-1", name: "Overview", description: "Recent traces" },
  },
  {
    group: "widgets",
    flags: [
      "--project-id",
      "p-1",
      "--dashboard-id",
      "d-1",
      "--title",
      "Recent traces",
      "--type",
      "trace_feed",
      "--spec",
      '{"filters":[],"limit":10}',
    ],
    body: {
      project_id: "p-1",
      dashboard_id: "d-1",
      title: "Recent traces",
      type: "trace_feed",
      spec: { filters: [], limit: 10 },
    },
  },
])("$group create posts its flags as a JSON body", async ({ group, flags, body }) => {
  vi.stubEnv("TRACEROOT_TOKEN", "test-session");
  const mintUrl = "https://auth.test/api/cli/token";
  const fake = createFakeFetch(({ url }) =>
    url === mintUrl
      ? jsonResponse({ accessToken: "test-access", expiresIn: 600 })
      : jsonResponse({ id: "created" }),
  );
  const program = buildProgram({
    registry: {
      fetchImpl: fake.fetchImpl,
      writers: { out: new StringSink(), err: new StringSink() },
    },
  });
  await program.parseAsync(
    [
      "--host",
      "https://api.test",
      "--auth-host",
      "https://auth.test",
      "--project",
      "default-project",
      "--json",
      group,
      "create",
      ...flags,
    ],
    { from: "user" },
  );

  const writes = fake.calls.filter(({ url }) => url !== mintUrl);
  expect(writes.map(({ url }) => url)).toEqual([`https://api.test/api/v1/public/${group}`]);
  const request = writes[0]?.init;
  expect(request?.method).toBe("POST");
  expect(new Headers(request?.headers).get("authorization")).toBe("Bearer test-access");
  expect(JSON.parse(String(request?.body))).toEqual(body);
});
