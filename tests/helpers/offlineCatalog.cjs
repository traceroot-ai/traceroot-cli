// A spawned help test may execute a real skills command. Keep the fixture disconnected.
globalThis.fetch = async () => {
  throw new TypeError("Catalog unavailable in this fixture.");
};
