import * as fs from "node:fs";

/** Deletes a test's folder. Windows holds it for a moment after the worker that ran in it is killed, hence the retries. */
export function removeFolder(folder: string) {
	fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
