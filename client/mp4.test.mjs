import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { interleaveMP4 } from "./mp4.mjs";

// The clip has half-second chunks and two seconds of audio up front, as iPhone
// videos do.
const clip = new Uint8Array(
  await readFile(new URL("../internal/api/testdata/clip.mp4", import.meta.url)),
).buffer;

test("video samples are put in time order", async () => {
  const ordered = await interleaveMP4(clip).arrayBuffer();
  assert.notDeepEqual(new Uint8Array(ordered), new Uint8Array(clip));
  // A second pass follows the rewritten offsets, so it only reproduces the file
  // when they are right and the samples are already in order.
  const again = await interleaveMP4(ordered).arrayBuffer();
  assert.deepEqual(new Uint8Array(again), new Uint8Array(ordered));
});

test("files that are not understood are left alone", () => {
  assert.equal(interleaveMP4(new ArrayBuffer(0)), undefined);
  assert.equal(
    interleaveMP4(new TextEncoder().encode("not a video").buffer),
    undefined,
  );
  assert.equal(interleaveMP4(clip.slice(0, clip.byteLength / 2)), undefined);
});
