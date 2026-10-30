"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const originalLoad = Module._load;
let currentMenu;
Module._load = function (name, ...args) {
  if (name === "siyuan") return {
    Plugin: class Plugin {},
    Menu: class Menu {
      constructor() { this.items = []; currentMenu = this; }
      addItem(item) { this.items.push(item); }
      addSeparator() {}
      open(options) { this.opened = options; }
    },
  };
  return originalLoad.call(this, name, ...args);
};
const MeetingPlugin = require("../src/main");
const store = require("../src/meeting-store");
Module._load = originalLoad;

// Waiting on a new recent-meeting query must not block opening the cached menu.
test("the cached menu opens before lookup completes and routes three recent meetings without duplicating the current meeting", async (t) => {
  let complete;
  t.mock.method(store, "listMeetings", () => new Promise((resolve) => { complete = resolve; }));
  const plugin = new MeetingPlugin();
  plugin.controller = { snapshot: () => ({ phase: "recording", meeting: { id: "current", title: "当前会议" } }) };
  plugin.recentMeetings = ["current", "first", "second", "third", "fourth"].map((id) => ({ id, title: id }));
  const opened = [];
  plugin.openMeetingTab = (id) => opened.push(id);
  const opening = plugin.openMenu({ getBoundingClientRect: () => ({ right: 20, bottom: 30 }) });
  t.after(() => complete([]));
  assert.deepEqual(currentMenu.opened, { x: 20, y: 34 });
  for (const item of currentMenu.items.filter((item) => item.icon === "iconMeetingCalendar")) item.click();
  assert.deepEqual(opened, ["first", "second", "third"]);
  complete([{ id: "updated", title: "已更新的会议" }]);
  await opening;
  assert.deepEqual(plugin.recentMeetings.map((item) => item.id), ["updated"]);
});
