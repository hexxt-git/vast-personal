import { S3Client } from "bun";
import type { Secrets } from "../config/schema.ts";
import { debugLog } from "../config/store.ts";
import { VM_HELPER_PY, VM_HELPER_SHA256 } from "../scripts/onstart.ts";

// SigV4 presigned URLs cannot outlive 7 days. After that a rebooted VM keeps its on-disk copy.
const PRESIGN_SECONDS = 7 * 24 * 3600;
const ASSET_PREFIX = "vast-personal-assets";

/** Splits `s3:https://endpoint/bucket[/prefix]` into endpoint + bucket. */
export function parseS3Repository(repo: string): { endpoint: string; bucket: string } {
  const raw = repo.trim().replace(/^s3:/i, "");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(
      `RESTIC_REPOSITORY must be an S3/R2 URL (s3:https://<endpoint>/<bucket>) to host the VM helper; got "${repo.split(":")[0]}:..."`,
    );
  }
  const bucket = url.pathname.split("/").filter(Boolean)[0];
  if (!/^https?:$/.test(url.protocol) || !bucket) {
    throw new Error("RESTIC_REPOSITORY must look like s3:https://<endpoint>/<bucket>[/prefix].");
  }
  return { endpoint: url.origin, bucket };
}

/**
 * Uploads the VM helper next to the restic repo (outside its directory layout) under a
 * content-addressed key and returns a time-limited GET URL for it.
 */
export async function publishVmHelper(secrets: Secrets): Promise<string> {
  const { endpoint, bucket } = parseS3Repository(secrets.RESTIC_REPOSITORY);
  const client = new S3Client({
    accessKeyId: secrets.AWS_ACCESS_KEY_ID,
    secretAccessKey: secrets.AWS_SECRET_ACCESS_KEY,
    endpoint,
    bucket,
    region: "auto",
  });
  const key = `${ASSET_PREFIX}/vm_helper-${VM_HELPER_SHA256.slice(0, 16)}.py`;
  const file = client.file(key);
  try {
    if (!(await file.exists())) {
      await file.write(VM_HELPER_PY, { type: "text/x-python" });
      debugLog("assets.helper_uploaded", { key });
    }
  } catch (err) {
    throw new Error(
      `Could not upload the VM helper to s3 bucket "${bucket}" (needs Object Read & Write): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return file.presign({ method: "GET", expiresIn: PRESIGN_SECONDS });
}
