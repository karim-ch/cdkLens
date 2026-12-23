// tsc only writes .ts output. The Python synth worker has to sit next to the compiled core.
import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("dist/core", { recursive: true });
copyFileSync("src/core/synth-worker.py", "dist/core/synth-worker.py");
