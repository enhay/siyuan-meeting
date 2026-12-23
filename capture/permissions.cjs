"use strict";

// Electron needs a synchronous boolean. A renderer callback passed through
// @electron/remote only queues an IPC message and returns undefined.
function installMediaPermissions(contents) {
  const id = contents.id;
  const allowed = (source, permission, details) =>
    source?.id === id && permission === "media" && details?.isMainFrame === true;

  contents.session.setPermissionCheckHandler((source, permission, origin, details) =>
    allowed(source, permission, details));
  contents.session.setPermissionRequestHandler((source, permission, respond, details) =>
    respond(allowed(source, permission, details)));
}

module.exports = { installMediaPermissions };
