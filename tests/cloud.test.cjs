"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const cloud = require("../src/cloud");
const tencent = require("../src/tencent");

test("Tencent submits mono meeting audio with speaker separation and returns null for queued tasks", async (t) => {
  const config = { secretId: "AKIDSYNTHETIC", secretKey: "synthetic-key" };
  const requests = [];
  t.mock.method(cloud, "tcCall", async (_config, service, version, action, body) => {
    requests.push({ service, version, action, body });
    return action === "GetUserAppId" ? { AppId: 12345 } : action === "CreateRecTask" ? { Data: { TaskId: 6789 } } : { Data: { Status: 0 } };
  });
  assert.equal(await tencent.getAppId(config), "12345");
  assert.equal(await tencent.submit(config, "https://synthetic.invalid/audio.wav"), "6789");
  assert.deepEqual(requests[1].body, { EngineModelType: "16k_zh_en_meeting", ChannelNum: 1, ResTextFormat: 1, SourceType: 0, Url: "https://synthetic.invalid/audio.wav", SpeakerDiarization: 1 });
  assert.equal(await tencent.query(config, "6789"), null);
});

test("a COS default endpoint supplies bucket and region without permitting arbitrary request hosts", () => {
  assert.deepEqual(cloud.parseCosEndpoint("https://meeting-1250000000.cos.ap-shanghai.myqcloud.com/"), {
    bucket: "meeting-1250000000", region: "ap-shanghai",
  });
  assert.deepEqual(cloud.parseCosEndpoint("meeting-1250000000.cos.ap-nanjing.myqcloud.com"), {
    bucket: "meeting-1250000000", region: "ap-nanjing",
  });
  for (const endpoint of ["https://example.com", "http://meeting-1250000000.cos.ap-shanghai.myqcloud.com",
    "https://meeting-1250000000.cos.ap-shanghai.myqcloud.com.evil.invalid",
    "https://user:secret@meeting-1250000000.cos.ap-shanghai.myqcloud.com/",
    "https://meeting-1250000000.cos.ap-shanghai.myqcloud.com/audio.wav?signature=example"]) {
    assert.throws(() => cloud.parseCosEndpoint(endpoint));
  }
});
