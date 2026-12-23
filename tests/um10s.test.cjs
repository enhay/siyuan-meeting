"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { um10sDeviceId } = require("../src/um10s");

test("hardware recording pins the physical UM10S even when the default points to it", () => {
  const alias = { deviceId: "default", label: "UM10S V1.2 " };
  const other = { deviceId: "builtin", label: "MacBook Pro麦克风" };
  const mic = { deviceId: "usb", label: "UM10S V1.2  (cafe:b20a)" };
  assert.equal(um10sDeviceId([alias, other, mic]), "usb");
  const windowsMic = { deviceId: "usb-win", label: "麦克风 (UM10S)" };
  const communications = { deviceId: "communications", label: "通讯 - 麦克风 (UM10S)" };
  assert.equal(um10sDeviceId([communications, other, windowsMic]), "usb-win");
  assert.throws(() => um10sDeviceId([alias, other]));
});
