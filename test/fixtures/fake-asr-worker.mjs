// Stands in for tools/asr-worker.py in tests: same JSON-lines protocol.
import readline from "node:readline";

process.stdout.write(`${JSON.stringify({ ready: true, model: "fake" })}\n`);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, path } = JSON.parse(line);
  if (path.endsWith("crash.oga")) process.exit(3);
  if (path.endsWith("broken.oga")) {
    process.stdout.write(`${JSON.stringify({ id, error: "LibsndfileError: unknown format" })}\n`);
    return;
  }
  if (path.endsWith("stuck.oga")) return;
  process.stdout.write(`${JSON.stringify({ id, text: `${process.pid}:${path}`, audioSeconds: 1.5, elapsedMs: 10 })}\n`);
});
