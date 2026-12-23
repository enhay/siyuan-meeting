"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { isAssetPath } = require("./util");

// Cleanup is optional. A missing, stale or partially synced attachment must
// never cost the user the local original.
async function removeVerifiedCopy(file, assetPath, root) {
  if (!isAssetPath(assetPath) || path.basename(file) !== "audio.wav") return false;
  let handle;
  try {
    const relative = path.relative(await fs.realpath(root), await fs.realpath(file)).split(path.sep);
    if (relative.length !== 3 || relative[0] === ".." || relative[2] !== "audio.wav") return false;
    const meta = JSON.parse(await fs.readFile(path.join(path.dirname(file), "recording.json"), "utf8"));
    if (meta.removeAfterVerifiedArchive !== true || !meta.archived || meta.asset !== assetPath ||
        meta.meetingId !== relative[0] || meta.recordingId !== relative[1]) return false;
    handle = await fs.open(file, "r");
    const before = await handle.stat();
    if (!before.isFile() || before.size <= 44) return false;
    const response = await fetch(`/${assetPath}`, { cache: "no-store", redirect: "error" });
    if (response.status !== 200 || !response.body) return false;
    let offset = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for await (const chunk of response.body) {
      for (let i = 0; i < chunk.length;) {
        const length = Math.min(chunk.length - i, buffer.length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        if (bytesRead !== length || !buffer.subarray(0, length).equals(chunk.subarray(i, i + length))) return false;
        offset += length;
        i += length;
      }
    }
    if (offset !== before.size) return false;
    await handle.close();
    handle = null;
    const after = await fs.lstat(file);
    if (after.dev !== before.dev || after.ino !== before.ino ||
        after.size !== before.size || after.mtimeMs !== before.mtimeMs) return false;
    await fs.unlink(file);
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

module.exports = { removeVerifiedCopy };
