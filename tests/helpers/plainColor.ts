import { afterEach, beforeEach, vi } from "vitest";

/** Let the output sink decide color unless a test explicitly sets a preference. */
export function withoutForcedColor(): void {
  beforeEach(() => {
    vi.stubEnv("FORCE_COLOR", undefined);
    vi.stubEnv("NO_COLOR", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
}
