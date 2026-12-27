import { endpoint, requestSchema } from "./schema.ts";

const request = requestSchema.parse(JSON.parse(process.env.SNAPSHOT || ""));
const headers = { Authorization: "Bearer " + process.env.GITHUB_TOKEN, "Content-Type": "application/json" };
const content = JSON.stringify({ versions: request.versions, savedAt: new Date().toISOString() }, null, 2) + "\n";
// The Contents API checks the file revision atomically, even across simultaneous workflow runs.
const result = await fetch(endpoint, {
  method: "PUT", headers,
  body: JSON.stringify({ branch: "main", message: "Back up dashboard strategy versions",
    sha: request.base, content: Buffer.from(content).toString("base64") })
});
if (!result.ok) throw new Error("GitHub rejected the backup (status " + result.status + "). Check for a newer revision.");
