import { sep } from "node:path";

/**
 * A filesystem path with `/` separators, whatever platform the run was on.
 *
 * `relative()` separates with a backslash on Windows, while `--service`, the
 * task and the report all spell a path with slashes. Splitting on the
 * platform's own separator rather than on every backslash is what leaves a
 * POSIX filename that genuinely contains one intact; `separator` is a parameter
 * so that behaviour can be pinned from a test on either platform.
 */
export function slashPath(path: string, separator: string = sep): string {
  return path.split(separator).join("/");
}
