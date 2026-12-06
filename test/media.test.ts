import { expect, test } from "vitest";
import {
  checkFlow, describeMedia, diffFlows, formatTrace, mockAdapter, openAIAdapter, parseFlow, runFlow, splitMedia,
  type JudgmentRequest,
} from "../src/index.js";
import { checked, examples, header } from "./support.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const photo = { data: PNG, mimeType: "image/png" };
const claim = examples.find(example => example.file === "claim-review")!;

const flow = (body: string, input = "photo: image?\n  photos: image[]\n  doc: pdf?\n  note: string") => `${header}
input {
  ${input}
}
output { value: string }
start -> a
${body}`;
const judge = (state: string, route = 'route { else -> return { value: "ok" } }') => flow(`judge a {
  state: ${state}
  q: bool { ask: "Is it?" default: false }
  ${route}
}`);
const guard = (test: string) => flow(`guard a { when ${test} -> return { value: "x" } else -> return { value: "y" } }`);
const codes = (source: string) => checkFlow(source).diagnostics.map(d => [d.code, d.message]);

test("media types parse in inputs, aliases, arrays, optionals, and records", () => {
  const program = parseFlow(`${header}
type Evidence = { shot: image, clip: video? }
input { a: image b: audio[] c: pdf? d: Evidence }
output { value: string }
start -> x
leaf x { return { value: "ok" } }`);
  expect(program.input.map(field => field.type.kind)).toEqual(["image", "array", "optional", "alias"]);
  expect(checkFlow(judge("[input.photo, input.photos, input.doc]")).ok).toBe(true);
  expect(checkFlow(judge("{ evidence: { shot: input.photo, all: input.photos }, note: input.note }")).ok).toBe(true);
});

test.each([
  ["output fields", flow('leaf a { return { value: "x" } }').replace("output { value: string }", "output { value: string shot: image? }"),
    [["JY204", "Output cannot contain media types"], ["JY204", "Return does not conform to output"]]],
  ["escalation returns", flow('escalate a { state: [input.note] ask: "x" returns: { shot: image } then -> return { value: "x" } on error -> return { value: "y" } }'),
    [["JY204", "Escalation returns cannot contain media types"]]],
  ["defaults", flow('leaf a { return { value: "x" } }', "photo: image? = null"), [["JY204", 'Media field "photo" cannot have a default']]],
  ["returns of media", flow("leaf a { return { value: input.photo } }"), [["JY204", "Return does not conform to output"]]],
  ["field access", guard('input.photo != null and input.photo.url == "x"'), [["JY202", "Media values have no fields"]]],
  ["ordering", guard("input.photo != null and input.photo > input.photo"), [["JY202", "Media values cannot be ordered"]]],
  ["equality between media", guard("input.photo != null and input.photo == input.photo"), [["JY202", "Media values can only be compared with null"]]],
  ["equality with a string", guard('input.photo != null and input.photo == "x"'), [["JY202", "Media values can only be compared with null"]]],
  ["membership", guard("input.photo != null and input.photo in input.photos"), [["JY202", "Media values cannot be tested for membership"]]],
  ["string built-ins", guard('input.photo != null and contains(input.photo, "x")'), [["JY202", "contains does not accept media values"]]],
  ["lower", guard('lower(input.doc) == "x"'), [["JY202", "lower does not accept media values"]]],
  ["any_in", guard("any_in(input.photos, input.photos)"), [["JY202", "any_in cannot compare media values"]]],
] as const)("media is rejected in %s", (_name, source, expected) => {
  expect(codes(source)).toEqual(expected);
});

test("media narrows against null and len counts media lists", () => {
  expect(codes(guard("input.photo != null and len(input.photos) > 1"))).toEqual([]);
  expect(codes(guard("input.photo == null or input.doc != null"))).toEqual([]);
  expect(codes(guard("len(input.photo) > 1"))).toEqual([["JY202", "len expects a non-null string or list"]]);
});

const base = { note: "n", photos: [] };
test.each([
  [{ url: "https://example.com/a.jpg" }, true],
  [{ url: "HTTP://example.com/a" , mimeType: "image/webp" }, true],
  [{ url: `data:image/png;base64,${PNG}` }, true],
  [photo, true],
  [{ ...photo, filename: "a.png", extra: 1 }, true],
  [{ url: "ftp://example.com/a.png" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "data:image/png,raw" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "data:image/png;base64," }, "Media url must be http(s) or a base64 data URL"],
  [{ url: `data:image/png;base64,${PNG}`, mimeType: "image/jpeg" }, "mimeType does not match the data URL"],
  [{ url: `data:application/pdf;base64,${PNG}` }, "Expected image/* media, got application/pdf"],
  [{ data: PNG }, "Media data needs a mimeType"],
  [{ data: "", mimeType: "image/png" }, "Media data must be non-empty base64"],
  [{ data: "not base64!", mimeType: "image/png" }, "Media data must be non-empty base64"],
  [{ data: PNG, mimeType: "png" }, "Invalid mimeType"],
  [{ data: PNG, mimeType: "audio/mpeg" }, "Expected image/* media, got audio/mpeg"],
  [{ data: PNG, mimeType: "image/png", filename: 3 }, "Media filename must be a string"],
  [{ url: "https://example.com/a.jpg", data: PNG }, "Media takes url or data, not both"],
  [{ data: "AA==", mimeType: "image/png; name=\"a b.png\"" }, true],
  [{ url: "https://user:pw@[::1]:8443/a?x=1#y" }, true],
  [{ url: "https://example.test:065535/a" }, true],
  [{ url: "https://a%c3%a9.test/a" }, true],
  [{ data: "A", mimeType: "image/png" }, "Media data must be non-empty base64"],
  [{ data: "AAA", mimeType: "image/png" }, "Media data must be non-empty base64"],
  [{ data: "A===", mimeType: "image/png" }, "Media data must be non-empty base64"],
  [{ data: "AB==", mimeType: "image/png" }, "Media data must be non-empty base64"],
  [{ data: "AA=A", mimeType: "image/png" }, "Media data must be non-empty base64"],
  [{ data: "AAAA AAAA", mimeType: "image/png" }, "Media data must be non-empty base64"],
  [{ data: "AAAA\n", mimeType: "image/png" }, "Media data must be non-empty base64"],
  [{ url: "data:image/png;base64,A" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https:// " }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https:///a.jpg" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://exa mple.com/a.jpg" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://example.com/a b.jpg" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://example.com\t/a.jpg" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://user@/a.jpg" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://example.com:http/a.jpg" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://[nothex]/a.jpg" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://[:]/a" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://[1::2::3]/a" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://example.test:99999/a" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://a%zz.test/a" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://a%ff.test/a" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://a%c3.test/a" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://a%20b.test/a" }, "Media url must be http(s) or a base64 data URL"],
  [{ url: "https://a..b/a.jpg" }, "Media url must be http(s) or a base64 data URL"],
  [{ data: PNG, mimeType: "image/png; charset" }, "Invalid mimeType"],
  [{ data: PNG, mimeType: "image/png;=x" }, "Invalid mimeType"],
  [{ data: PNG, mimeType: "image/png;;" }, "Invalid mimeType"],
  [{ data: PNG, mimeType: "image/png; a=\"open" }, "Invalid mimeType"],
  [{ data: PNG, mimeType: "image/png; a=b c" }, "Invalid mimeType"],
  [{ data: PNG, mimeType: "image/png\n" }, "Invalid mimeType"],
  [{ data: PNG, mimeType: " image/png" }, "Invalid mimeType"],
  [{ url: `data:image/png;junk;base64,${PNG}` }, "Invalid mimeType"],
  [{}, "Expected image media: { url } or { data, mimeType }"],
  ["https://example.com/a.jpg", "Expected image media: { url } or { data, mimeType }"],
] as const)("validates image descriptor %j", async (photo, expected) => {
  const run = runFlow(checked(flow('leaf a { return { value: "ok" } }')), { ...base, photo }, { adapter: mockAdapter({}) });
  if (expected === true) await expect(run).resolves.toMatchObject({ output: { value: "ok" } });
  else await expect(run).rejects.toMatchObject({ issues: [{ path: "$.photo", message: expected }] });
});

test("pdf accepts only application/pdf; audio and video accept their families", async () => {
  const source = flow('leaf a { return { value: "ok" } }', "doc: pdf a: audio v: video");
  const run = (input: object) => runFlow(checked(source), input, { adapter: mockAdapter({}) });
  const ok = { doc: { data: PNG, mimeType: "application/pdf" }, a: { data: PNG, mimeType: "audio/webm;codecs=opus" },
    v: { url: "https://example.com/v.mp4", mimeType: "video/mp4" } };
  await expect(run(ok)).resolves.toBeTruthy();
  await expect(run({ ...ok, doc: { url: "https://example.com/a", mimeType: "application/json" } }))
    .rejects.toMatchObject({ issues: [{ path: "$.doc", message: "Expected application/pdf media, got application/json" }] });
});

test("the claim example sends media references, summarizes traces, and counts reference tokens", async () => {
  const adapter = mockAdapter(claim.script);
  const flow = checked(claim.source);
  const { output, trace } = await runFlow(flow, claim.input, { adapter, includeState: true });
  expect(output).toBe("instant_approve");
  const request = adapter.calls[0] as JudgmentRequest;
  expect(request.media).toEqual([{ kind: "image", path: ["damage_photo"] }, { kind: "pdf", path: ["invoice"] }]);
  expect((request.state as Record<string, unknown>).invoice).toEqual(claim.input.invoice);
  const judge = trace.steps.find(step => step.kind === "judge")!;
  expect("projection" in judge && judge.projection.map(p => p.value)).toEqual([
    claim.input.description, "<image image/png 523 B>", "<pdf application/pdf 802 B>",
  ]);
  const text = formatTrace(trace);
  expect(text).toContain("state invoice ← input.invoice = \"<pdf application/pdf 802 B>\"");
  expect(text).not.toContain((claim.input.invoice as { data: string }).data);
  expect(text).not.toContain((claim.input.damage_photo as { data: string }).data);
});

test("media never counts its payload toward max_state_tokens, but its reference estimate does", async () => {
  const big = { data: "A".repeat(400_000), mimeType: "image/png" };
  const source = (tokens: number) => judge("[input.photo]", 'on error -> return { value: "skipped" } route { else -> return { value: "ok" } }')
    .replace('1.14" }', `1.14" max_state_tokens: ${tokens} }`);
  const run = (tokens: number) => runFlow(checked(source(tokens)), { ...base, photo: big },
    { adapter: mockAdapter({ judge: { a: { q: { type: "bool", p: 0.9 } } } }), includeState: true });
  const fits = await run(261);
  expect(fits.trace.judgeCalls).toBe(1);
  expect(fits.trace.steps[0]).toMatchObject({ projection: [{ value: "<image image/png 293 KB>" }] });
  const tooSmall = await run(260);
  expect(tooSmall.output).toEqual({ value: "skipped" });
  expect(tooSmall.trace.steps[0]).toMatchObject({ attempted: false, failure: { code: "state_too_large" } });
});

test("stateHash covers media bytes, so diffFlows replays only unchanged evidence", async () => {
  const flow = checked(claim.source);
  const cases = [{ id: "same", input: claim.input },
    { id: "new-photo", input: { ...claim.input, damage_photo: photo } }];
  const baseline = Object.fromEntries(await Promise.all(cases.map(async ({ id }) =>
    [id, (await runFlow(flow, claim.input, { adapter: mockAdapter(claim.script) })).trace])));
  const adapter = mockAdapter(claim.script);
  const result = await diffFlows({ before: flow, after: flow, cases, baseline, adapter });
  expect(result.liveCalls).toBe(1);
  expect(((adapter.calls[0] as JudgmentRequest).state as Record<string, unknown>).damage_photo).toEqual(photo);
});

test("splitMedia marks media in JSON context, unpacks data URLs, and drops context for a lone value", () => {
  const state = { note: "hi", shots: [{ url: `data:image/png;base64,${PNG}` }, { url: "https://x.test/b.jpg" }] };
  expect(splitMedia(state, [{ kind: "image", path: ["shots", 0] }, { kind: "image", path: ["shots", 1] }])).toEqual({
    context: { note: "hi", shots: ["[image 1]", "[image 2]"] },
    parts: [{ kind: "image", data: PNG, mimeType: "image/png" }, { kind: "image", url: "https://x.test/b.jpg" }],
  });
  expect(splitMedia({ doc: { data: PNG, mimeType: "application/pdf" } }, [{ kind: "pdf", path: ["doc"] }]))
    .toEqual({ parts: [{ kind: "pdf", data: PNG, mimeType: "application/pdf" }] });
  expect(describeMedia("video", { data: "A".repeat(2_000_000), mimeType: "Video/MP4" })).toBe("<video video/mp4 1.4 MB>");
});

test("remote media summaries show only scheme and host, never paths, queries, fragments, or credentials", () => {
  const signed = "HTTPS://user:secret@Bucket.S3.Amazonaws.com:443/claims/a.jpg?X-Amz-Signature=deadbeef&X-Amz-Credential=k#frag";
  expect(describeMedia("image", { url: signed, mimeType: "Image/JPEG; q=1" })).toBe("<image https://bucket.s3.amazonaws.com>");
  expect(describeMedia("pdf", { url: "http://[::1]:8080/a.pdf?token=t" })).toBe("<pdf http://[::1]>");
});

test("a MIME-less URL in a union of several media kinds is rejected as ambiguous", async () => {
  const source = flow('leaf a { return { value: "ok" } }', "scan: image | pdf\n  maybe: (audio | video)[]");
  const run = (input: object) => runFlow(checked(source), { scan: { url: "https://x.test/s.pdf", mimeType: "application/pdf" }, maybe: [], ...input },
    { adapter: mockAdapter({}) });
  await expect(run({})).resolves.toMatchObject({ output: { value: "ok" } });
  await expect(run({ scan: { url: `data:application/pdf;base64,${PNG}` } })).resolves.toBeTruthy();
  await expect(run({ scan: { url: "https://x.test/s" } })).rejects.toMatchObject({ issues: [{ path: "$.scan",
    message: "A MIME-less media url is ambiguous in image | pdf: add a mimeType or use a data: URL" }] });
  await expect(run({ maybe: [{ url: "https://x.test/m" }] })).rejects.toMatchObject({ issues: [{ path: "$.maybe[0]",
    message: "A MIME-less media url is ambiguous in audio | video: add a mimeType or use a data: URL" }] });
});

test("array and record literals keep each element's media kind", async () => {
  const source = judge("{ extra: [input.voice, input.scan], nested: { scans: [input.scan, input.photo] } }")
    .replace("photo: image?", "photo: image?\n  voice: audio\n  scan: pdf");
  const adapter = mockAdapter({ judge: { a: { q: { type: "bool", p: 0.9 } } } });
  const { trace } = await runFlow(checked(source), { ...base, photo: { url: "https://x.test/p" }, doc: null,
    voice: { url: "https://x.test/v" }, scan: { url: "https://x.test/s" } }, { adapter, includeState: true });
  expect((adapter.calls[0] as JudgmentRequest).media).toEqual([
    { kind: "audio", path: ["extra", 0] }, { kind: "pdf", path: ["extra", 1] },
    { kind: "pdf", path: ["nested", "scans", 0] }, { kind: "image", path: ["nested", "scans", 1] },
  ]);
  expect(trace.steps[0]).toMatchObject({ projection: [
    { name: "extra", value: ["<audio https://x.test>", "<pdf https://x.test>"] },
    { name: "nested", value: { scans: ["<pdf https://x.test>", "<image https://x.test>"] } },
  ] });
});

test("null-coalescing ?? preserves the selected operand's media kind and record shape", async () => {
  const source = judge("{ doc: input.photo ?? input.invoice, rec: input.plain ?? input.photo, nested: (input.a ?? input.b).item }",
    'on error -> return { value: "err" } route { else -> return { value: "ok" } }')
    .replace("photo: image?",
      "photo: image?\n  invoice: pdf\n  plain: { data: string, mimeType: string }?\n  a: { item: image }?\n  b: { item: pdf }");
  const compiled = checked(source);
  const adapter = mockAdapter({ judge: { a: { q: { type: "bool", p: 0.9 } } } });
  const input = { ...base, photo: null, doc: null, invoice: { url: "https://x.test/inv" },
    plain: null, a: null, b: { item: { url: "https://x.test/b" } } };
  const { trace } = await runFlow(compiled, input, { adapter, includeState: true });
  expect((adapter.calls[0] as JudgmentRequest).media).toEqual([
    { kind: "pdf", path: ["doc"] },
    { kind: "pdf", path: ["nested"] },
  ]);
  expect(trace.steps[0]).toMatchObject({ projection: [
    { name: "doc", value: "<pdf https://x.test>" },
    { name: "rec", value: null },
    { name: "nested", value: "<pdf https://x.test>" },
  ] });

  // A record-shaped left operand on ?? must not swallow a right-hand inline image or leak its bytes.
  const imgFallback = judge("{ x: input.plain ?? input.fallback }", 'on error -> return { value: "err" } route { else -> return { value: "ok" } }')
    .replace("photo: image?", "photo: image?\n  plain: { data: string, mimeType: string }?\n  fallback: image");
  const imgAdapter = mockAdapter({ judge: { a: { q: { type: "bool", p: 0.9 } } } });
  const res = await runFlow(checked(imgFallback), { ...base, photo: null, doc: null, plain: null, fallback: photo },
    { adapter: imgAdapter, includeState: true });
  expect((imgAdapter.calls[0] as JudgmentRequest).media).toEqual([{ kind: "image", path: ["x"] }]);
  expect(res.trace.steps[0]).toMatchObject({ projection: [{ name: "x", value: "<image image/png 70 B>" }] });
  expect(formatTrace(res.trace)).not.toContain(PNG);

  // When plain IS present, it stays a plain record and is not tagged as media.
  const plainAdapter = mockAdapter({ judge: { a: { q: { type: "bool", p: 0.9 } } } });
  const plainRes = await runFlow(checked(imgFallback),
    { ...base, photo: null, doc: null, plain: { data: "hello", mimeType: "text/plain" }, fallback: photo },
    { adapter: plainAdapter, includeState: true });
  expect(plainAdapter.calls[0]).not.toHaveProperty("media");
  expect(plainRes.trace.steps[0]).toMatchObject({ projection: [{ name: "x", value: { data: "hello", mimeType: "text/plain" } }] });

  // With OpenAI, a null photo coalescing to a MIME-less PDF URL fails closed as uncounted unsupported_media (0 HTTP calls).
  const requests: unknown[] = [];
  const fetch = (async () => { requests.push(1); throw new Error("unexpected HTTP"); }) as unknown as typeof globalThis.fetch;
  const oaFlow = checked(source.replace("1.14\"", '1.14" data_collection: allow'));
  const oaRun = await runFlow(oaFlow, input, { adapter: openAIAdapter({ apiKey: "k", fetch }) });
  expect(requests).toHaveLength(0);
  expect(oaRun.output).toEqual({ value: "err" });
  expect(oaRun.trace.judgeCalls).toBe(0);
  expect(oaRun.trace.steps[0]).toMatchObject({ attempted: false, failure: { code: "unsupported_media" } });
  // Discriminated record union under (input.a ?? input.b).item and direct input.u.item preserves the matched member.
  const discSource = judge("{ from_coalesce: (input.u ?? input.fallback).item, direct: input.d.item }",
    'on error -> return { value: "err" } route { else -> return { value: "ok" } }')
    .replace("photo: image?",
      `photo: image?
  u: ({ kind: "plain", item: { data: string, mimeType: string } } | { kind: "photo", item: image } | { kind: "pdf", item: pdf })?
  fallback: { kind: "pdf", item: pdf }
  d: { kind: "plain", item: { data: string, mimeType: string } } | { kind: "photo", item: image }`);
  const discFlow = checked(discSource);
  const discAdapter = mockAdapter({ judge: { a: { q: { type: "bool", p: 0.9 } } } });
  const discPdf = await runFlow(discFlow, {
    ...base, photo: null, doc: null,
    u: { kind: "pdf", item: { url: "https://x.test/u.pdf" } },
    fallback: { kind: "pdf", item: { url: "https://x.test/f.pdf" } },
    d: { kind: "photo", item: photo },
  }, { adapter: discAdapter, includeState: true });
  expect((discAdapter.calls[0] as JudgmentRequest).media).toEqual([
    { kind: "pdf", path: ["from_coalesce"] },
    { kind: "image", path: ["direct"] },
  ]);
  expect(discPdf.trace.steps[0]).toMatchObject({ projection: [
    { name: "from_coalesce", value: "<pdf https://x.test>" },
    { name: "direct", value: "<image image/png 70 B>" },
  ] });
  expect(formatTrace(discPdf.trace)).not.toContain(PNG);

  const discImgAdapter = mockAdapter({ judge: { a: { q: { type: "bool", p: 0.9 } } } });
  const discImg = await runFlow(discFlow, {
    ...base, photo: null, doc: null,
    u: { kind: "photo", item: photo },
    fallback: { kind: "pdf", item: { url: "https://x.test/f.pdf" } },
    d: { kind: "plain", item: { data: "hello", mimeType: "text/plain" } },
  }, { adapter: discImgAdapter, includeState: true });
  expect((discImgAdapter.calls[0] as JudgmentRequest).media).toEqual([
    { kind: "image", path: ["from_coalesce"] },
  ]);
  expect(discImg.trace.steps[0]).toMatchObject({ projection: [
    { name: "from_coalesce", value: "<image image/png 70 B>" },
    { name: "direct", value: { data: "hello", mimeType: "text/plain" } },
  ] });
  expect(formatTrace(discImg.trace)).not.toContain(PNG);
});

test("flows without media compile and request exactly as before", async () => {
  const adapter = mockAdapter({ judge: { a: { q: { type: "bool", p: 0.9 } } } });
  const source = judge("[input.note]");
  const compiled = checked(source);
  expect(compiled.nodes.a).not.toHaveProperty("stateTypes");
  await runFlow(compiled, { ...base, photo: null }, { adapter });
  expect(adapter.calls[0]).not.toHaveProperty("media");
});
