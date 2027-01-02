// Checks a downloaded backup in the browser: every record is present and nothing was changed.
const damaged = () => new Error("This file is damaged, cut short or not a Zamorin backup. Do not rely on it.");

export async function checkBackupFile(blob) {
  let bytes;
  try {
    bytes = new Uint8Array(await new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  } catch {
    throw damaged();
  }
  const decoder = new TextDecoder();
  const end = bytes.length - 1; // the file ends with a line break
  const lastLine = bytes.lastIndexOf(10, end - 1) + 1;
  const firstBreak = bytes.indexOf(10);
  let manifest;
  let summary;
  try {
    manifest = JSON.parse(decoder.decode(bytes.subarray(0, firstBreak)));
    summary = JSON.parse(decoder.decode(bytes.subarray(lastLine, end)));
  } catch {
    throw damaged();
  }
  if (manifest.format !== "zamorin-backup" || summary.end !== true) throw damaged();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.subarray(0, lastLine)));
  const sha256 = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (sha256 !== summary.sha256) throw damaged();
  return { createdAt: manifest.createdAt, total: summary.total };
}
