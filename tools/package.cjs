"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const windows = process.argv.includes("--windows-um10s");
const output = windows ? "siyuan-meeting-Windows-UM10S.zip" : "package.zip";
const args = ["archive", "--format=zip", `--output=docs/reports/${output}`];
if (windows) {
  const dir = path.join(root, "tools", "um10s-windows");
  const binary = path.join(root, ".scratch", "um10s.exe");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", binary, "."], {
    cwd: dir, stdio: "inherit", env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" },
  });
  args.push("--prefix=capture/", "--add-file=.scratch/um10s.exe", "--add-file=tools/um10s-windows/Go-LICENSE.txt", "--prefix=");
}
execFileSync("git", [...args, "HEAD", "index.js", "index.css", "plugin.json", "README.md",
  "LICENSE", "icon.png", "preview.png", "capture", "float", "i18n"], { cwd: root, stdio: "inherit" });
