"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { um10sDeviceId } = require("../src/um10s");

test("hardware recording pins the physical UM10S even when the default points to it", () => {
  const alias = { deviceId: "default", label: "UM10S V1.2 " };
  const other = { deviceId: "builtin", label: "MacBook Pro麦克风" };
  const mic = { deviceId: "usb", label: "UM10S V1.2  (cafe:b20a)" };
  assert.equal(um10sDeviceId([alias, other, mic]), "usb");
  assert.throws(() => um10sDeviceId([alias, other]));
});
