// Imported first by the entry point so it runs before node:sqlite loads.
// node:sqlite prints an ExperimentalWarning on load; it's harmless and only clutters
// the MCP client's log. Node prints warnings through its own 'warning' listener, so that
// listener is replaced with one that skips this warning and prints every other one.
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name === "ExperimentalWarning" && /SQLite/i.test(w.message)) return;
  console.error(`${w.name}: ${w.message}`);
});
