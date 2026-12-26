// Starts the tests' stub TraceRoot host for scripts/record-eval-fixtures.sh, answering every route
// an uploaded run uses but failing to complete the run, so a runner keeps the run it finished.
//
//   node --import <tsx> scripts/eval-fixture-stub.ts <url file> <api key>
//
// Writes the stub's URL to <url file> once it listens, and runs until it gets SIGTERM.
import { writeFileSync } from "node:fs";
import { startTraceRootStub } from "../tests/helpers/traceRootStub.ts";

const [urlFile, apiKey] = process.argv.slice(2);
if (urlFile === undefined || apiKey === undefined) {
  process.stderr.write("usage: eval-fixture-stub.ts <url file> <api key>\n");
  process.exit(1);
}
const stub = await startTraceRootStub({ apiKey, failCompletion: true });
writeFileSync(urlFile, stub.url);
process.on("SIGTERM", () => {
  void stub.close().then(() => process.exit(0));
});
