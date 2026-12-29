import { test } from "node:test";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { z } from "zod";
import assert from "node:assert/strict";
import { isBlockedAddress, registerMediaTools } from "./media.js";

type Args = Record<string, unknown>;
type Handler = (args: Args) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function harness(result: unknown = {}) {
  const calls: { service: string; method: string; params: Args; opts?: Args }[] = [];
  const schemas: Record<string, z.AnyZodObject> = {};
  const tools: Record<string, Handler> = {};
  const client = {
    call: async (service: string, method: string, params: Args, opts?: Args) => {
      calls.push({ service, method, params, opts });
      return result;
    },
  };
  const server = {
    registerTool: (name: string, cfg: { inputSchema: z.ZodRawShape }, handler: Handler) => {
      schemas[name] = z.object(cfg.inputSchema);
      tools[name] = handler;
    },
  };
  registerMediaTools(server as never, client as never);
  return { calls, tools, schemas };
}

test("get_ad_images selects by hashes and reads adimages", async () => {
  const { calls, tools } = harness();
  await tools.get_ad_images({ hashes: ["abc"] });
  assert.equal(calls[0].service, "adimages");
  assert.deepEqual(calls[0].params.SelectionCriteria, { AdImageHashes: ["abc"] });
  const fields = calls[0].params.FieldNames;
  assert.ok(Array.isArray(fields) && fields.includes("AdImageHash"));
});

test("get_ad_videos selects by ids and reads advideos", async () => {
  const { calls, tools } = harness();
  await tools.get_ad_videos({ ids: [5], limit: 3 });
  assert.equal(calls[0].service, "advideos");
  assert.deepEqual(calls[0].params.SelectionCriteria, { Ids: ["5"] });
  assert.deepEqual(calls[0].params.Page, { Limit: 3, Offset: 0 });
});

test("upload_ad_video queues the URL and get_ad_videos preserves opaque ids on v501", async () => {
  const id = "00-abc_123";
  const { calls, tools, schemas } = harness({ AddResults: [{ Id: id }] });
  const url = "https://93.184.216.34/clip.mp4?key=x%2By";
  const upload = await tools.upload_ad_video(schemas.upload_ad_video.parse({ url }));
  const ids = [JSON.parse(upload.content[0].text).AddResults[0].Id];
  await tools.get_ad_videos(schemas.get_ad_videos.parse({ ids }));
  assert.deepEqual(calls, [
    { service: "advideos", method: "add", params: { AdVideos: [{ Url: url }] }, opts: { apiVersion: "v501" } },
    {
      service: "advideos", method: "get", opts: { apiVersion: "v501" },
      params: { SelectionCriteria: { Ids: [id] }, FieldNames: ["Id", "Status"], Page: { Limit: 1, Offset: 0 } },
    },
  ]);
});

test("get_ad_videos rejects empty, excessive or lossy ids", () => {
  const { schemas } = harness();
  for (const ids of [[], [""], Array(11).fill("a"), [Number.MAX_SAFE_INTEGER + 1]]) {
    assert.equal(schemas.get_ad_videos.safeParse({ ids }).success, false);
  }
  assert.ok(schemas.get_ad_videos.safeParse({ ids: [5, "9007199254740993"] }).success);
});

test("upload_ad_video refuses nonpublic URLs and reports per-item errors", async () => {
  const { calls, tools } = harness({ AddResults: [{ Errors: [{ Code: 1, Message: "Bad video" }] }] });
  for (const url of ["https://[::1]/clip", "http://93.184.216.34/clip", "https://user@93.184.216.34/clip", "file:///clip"]) {
    assert.equal((await tools.upload_ad_video({ url })).isError, true);
  }
  assert.equal(calls.length, 0);
  const result = await tools.upload_ad_video({ url: "https://93.184.216.34/clip" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Bad video/);
});

test("get_creatives reads creatives with an empty selection by default", async () => {
  const { calls, tools } = harness();
  await tools.get_creatives({});
  assert.equal(calls[0].service, "creatives");
  assert.deepEqual(calls[0].params.SelectionCriteria, {});
});

test("upload_ad_image sends base64 to adimages/add", async () => {
  const { calls, tools } = harness();
  await tools.upload_ad_image({ name: "Cover", imageData: "QUJD" });
  assert.equal(calls[0].service, "adimages");
  assert.equal(calls[0].method, "add");
  assert.deepEqual(calls[0].params.AdImages, [{ Name: "Cover", ImageData: "QUJD" }]);
});

test("upload_ad_image strips a data: URL prefix from imageData", async () => {
  const { calls, tools } = harness();
  await tools.upload_ad_image({ name: "Cover", imageData: "data:image/png;base64,QUJD" });
  assert.deepEqual(calls[0].params.AdImages, [{ Name: "Cover", ImageData: "QUJD" }]);
});

test("upload_ad_image rejects when neither url nor imageData is given", async () => {
  const { calls, tools } = harness();
  const res = await tools.upload_ad_image({ name: "Cover" });
  assert.equal(res.isError, true);
  assert.equal(calls.length, 0);
});

test("upload_ad_image rejects a non-http(s) image URL before any fetch/upload", async () => {
  const { calls, tools } = harness();
  const res = await tools.upload_ad_image({ name: "Cover", url: "ftp://evil.example/x" });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /http\(s\)/);
  assert.equal(calls.length, 0);
});

// ---- SSRF guard on model-supplied image URLs ----

function mockFetch(handler: (url: string) => Response) {
  const original = [http.get, https.get] as const;
  const fetches: { url: string; init: http.RequestOptions }[] = [];
  const get = (url: URL, init: http.RequestOptions, respond: (res: Readable) => void) => {
    fetches.push({ url: url.href, init });
    const res = handler(url.href);
    const stream = Readable.from((async function* () {
      yield Buffer.from(await res.arrayBuffer());
    })());
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => { headers[key] = value; });
    respond(Object.assign(stream, { statusCode: res.status, headers }));
    return stream;
  };
  http.get = get as unknown as typeof http.get;
  https.get = get as unknown as typeof https.get;
  return {
    fetches,
    restore() {
      [http.get, https.get] = original;
    },
  };
}

test("upload_ad_image pins the checked DNS answers without changing TLS hostname", async (t) => {
  const addresses = [{ address: "93.184.216.34", family: 4 }];
  const lookup = t.mock.method(dns, "lookup", async () => addresses);
  const mock = mockFetch(() => new Response("ABC", { headers: { "Content-Type": "image/png" } }));
  t.after(mock.restore);
  const { tools } = harness();
  const url = "https://cdn.example/cover.png";
  const res = await tools.upload_ad_image({ name: "Cover", url });
  assert.equal(res.isError, undefined);
  const request = mock.fetches[0];
  assert.equal(request.url, url);
  assert.equal(request.init.agent, false);
  const results: unknown[] = [];
  request.init.lookup!("cdn.example", { all: true }, (err, ips) => {
    assert.ifError(err);
    results.push(ips);
  });
  assert.deepEqual(results, [addresses]);
  assert.equal(lookup.mock.callCount(), 1);
});

test("mixed DNS answers block both uploads", async (t) => {
  t.mock.method(dns, "lookup", async () => [
    { address: "93.184.216.34", family: 4 }, { address: "fc00::1", family: 6 },
  ]);
  const mock = mockFetch(() => new Response("ABC"));
  t.after(mock.restore);
  const { calls, tools } = harness();
  const url = "https://cdn.example/file";
  assert.equal((await tools.upload_ad_image({ name: "Cover", url })).isError, true);
  assert.equal((await tools.upload_ad_video({ url })).isError, true);
  assert.equal(mock.fetches.length, 0);
  assert.equal(calls.length, 0);
});

test("upload_ad_image enforces the size cap without Content-Length", async (t) => {
  const mock = mockFetch(() => new Response(new Uint8Array(10 * 1024 * 1024 + 1)));
  t.after(mock.restore);
  const { calls, tools } = harness();
  const res = await tools.upload_ad_image({ name: "Cover", url: "https://93.184.216.34/cover" });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /10 МБ/);
  assert.equal(calls.length, 0);
});

test("upload_ad_image refuses redirects from HTTPS to HTTP", async (t) => {
  const mock = mockFetch(() => Response.redirect("http://93.184.216.34/real.png"));
  t.after(mock.restore);
  const { calls, tools } = harness();
  const res = await tools.upload_ad_image({ name: "Cover", url: "https://93.184.216.34/cover" });
  assert.equal(res.isError, true);
  assert.equal(mock.fetches.length, 1);
  assert.equal(calls.length, 0);
});

test("isBlockedAddress covers private, loopback, link-local and IPv6 forms", () => {
  for (const blocked of [
    "127.0.0.1",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "100.64.0.1", // CGNAT
    "0.0.0.0",
    "::1",
    "::",
    "fd12::1", // ULA
    "fe80::1", // link-local
    "fe80::1%en0",
    "::ffff:127.0.0.1", // IPv4-mapped, dotted
    "::ffff:7f00:1", // IPv4-mapped, hex
    "0:0:0:0:0:0:0:1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "224.0.0.1",
    "not-an-ip",
  ]) {
    assert.equal(isBlockedAddress(blocked), true, `${blocked} must be blocked`);
  }
  for (const allowed of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2a02:6b8::2:242"]) {
    assert.equal(isBlockedAddress(allowed), false, `${allowed} must be allowed`);
  }
});

test("upload_ad_image rejects private/loopback/metadata URLs before any fetch", async () => {
  const mock = mockFetch(() => new Response("nope", { status: 200 }));
  try {
    const { calls, tools } = harness();
    for (const url of [
      "http://127.0.0.1/img.png",
      "http://10.0.0.5/img.png",
      "http://169.254.169.254/latest/meta-data",
      "http://192.168.1.1/router",
      "http://[::1]/img.png",
      "http://[::ffff:127.0.0.1]/img.png",
      "http://localhost/img.png", // resolves locally to loopback
    ]) {
      const res = await tools.upload_ad_image({ name: "Cover", url });
      assert.equal(res.isError, true, `${url} must be rejected`);
      // localhost goes through DNS: in a sandbox without resolution it fails with the
      // "cannot resolve" message instead — both are a refusal before any fetch.
      assert.match(res.content[0].text, /приватный или служебный адрес|Не удалось разрешить хост/);
    }
    assert.equal(mock.fetches.length, 0); // nothing was fetched
    assert.equal(calls.length, 0); // nothing was uploaded
  } finally {
    mock.restore();
  }
});

test("upload_ad_image follows redirects manually and blocks a hop onto a private address", async () => {
  const mock = mockFetch((url) => {
    if (url.startsWith("http://93.184.216.34/")) {
      return new Response(null, {
        status: 302,
        headers: { Location: "http://127.0.0.1/secret" },
      });
    }
    throw new Error("must not fetch the private hop");
  });
  try {
    const { calls, tools } = harness();
    const res = await tools.upload_ad_image({ name: "Cover", url: "http://93.184.216.34/img.png" });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /приватный или служебный адрес/);
    assert.equal(mock.fetches.length, 1); // only the first hop was fetched
    assert.equal(calls.length, 0);
  } finally {
    mock.restore();
  }
});

test("upload_ad_image follows a public redirect and uploads the image", async () => {
  const mock = mockFetch((url) => {
    if (url === "http://93.184.216.34/img.png") {
      return new Response(null, {
        status: 302,
        headers: { Location: "http://93.184.216.35/real.png" },
      });
    }
    return new Response("ABC", { status: 200, headers: { "Content-Type": "image/png" } });
  });
  try {
    const { calls, tools } = harness();
    const res = await tools.upload_ad_image({ name: "Cover", url: "http://93.184.216.34/img.png" });
    assert.equal(res.isError, undefined);
    assert.equal(mock.fetches.length, 2);
    assert.equal(mock.fetches[1].url, "http://93.184.216.35/real.png");
    assert.deepEqual(calls[0].params.AdImages, [{ Name: "Cover", ImageData: "QUJD" }]); // base64("ABC")
  } finally {
    mock.restore();
  }
});

test("upload_ad_image rejects an explicit non-image Content-Type", async () => {
  const mock = mockFetch(
    () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  );
  try {
    const { calls, tools } = harness();
    const res = await tools.upload_ad_image({ name: "Cover", url: "http://93.184.216.34/img.png" });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /не изображение/);
    assert.equal(calls.length, 0);
  } finally {
    mock.restore();
  }
});
