// WebKitGTK stalls on a video whose file runs one track ahead of the other:
// the paused audio queue fills before enough of the picture is read. iPhone
// videos open with two seconds of audio and store each track in half-second
// chunks, so their samples have to be put in time order one by one.

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
const PLAYABLE = new Set(["vide", "soun"]);
// Uncompressed audio has a sample per frame, which is too many to move singly.
const MAX_SAMPLES = 500000;

function fourCC(view, at) {
  return String.fromCharCode(
    view.getUint8(at),
    view.getUint8(at + 1),
    view.getUint8(at + 2),
    view.getUint8(at + 3),
  );
}
function uint64(view, at) {
  return view.getUint32(at) * 2 ** 32 + view.getUint32(at + 4);
}
function boxes(view, from, to) {
  const found = [];
  for (let at = from; at < to;) {
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) {
      size = uint64(view, at + 8);
      header = 16;
    } else if (size === 0) size = to - at;
    if (size < header || at + size > to) throw new Error("bad box");
    const type = fourCC(view, at + 4);
    const box = { type, start: at, body: at + header, end: at + size };
    if (CONTAINERS.has(type)) box.children = boxes(view, box.body, box.end);
    found.push(box);
    at += size;
  }
  return found;
}
function descend(box, ...path) {
  for (const type of path)
    box = box?.children.find((child) => child.type === type);
  return box;
}
function trackKind(view, trak) {
  const handler = descend(trak, "mdia", "hdlr");
  return handler && fourCC(view, handler.body + 8);
}
// Lists a track's samples with their position, length, and start in seconds.
function trackSamples(view, trak) {
  const header = descend(trak, "mdia", "mdhd").body;
  const timescale = view.getUint32(header + (view.getUint8(header) ? 20 : 12));
  const table = descend(trak, "mdia", "minf", "stbl");
  const times = descend(table, "stts").body + 8;
  const runs = descend(table, "stsc").body + 8;
  const runCount = view.getUint32(runs - 4);
  const sizes = descend(table, "stsz").body + 4;
  const fixedSize = view.getUint32(sizes);
  const count = view.getUint32(sizes + 4);
  const wide = descend(table, "co64");
  const offsets = (wide || descend(table, "stco")).body + 8;
  const chunkCount = view.getUint32(offsets - 4);
  if (count > MAX_SAMPLES) throw new Error("too many samples");
  const samples = [];
  let run = 0;
  let ticks = 0;
  let time = times;
  let left = view.getUint32(time);
  for (let chunk = 0; chunk < chunkCount; chunk++) {
    if (
      run + 1 < runCount &&
      view.getUint32(runs + (run + 1) * 12) <= chunk + 1
    )
      run++;
    if (view.getUint32(runs + run * 12 + 8) !== 1)
      throw new Error("several sample descriptions");
    let start = wide
      ? uint64(view, offsets + chunk * 8)
      : view.getUint32(offsets + chunk * 4);
    for (let i = view.getUint32(runs + run * 12 + 4); i > 0; i--) {
      if (samples.length === count) throw new Error("extra samples");
      const length =
        fixedSize || view.getUint32(sizes + 8 + samples.length * 4);
      if (start + length > view.byteLength) throw new Error("bad sample");
      samples.push({ start, length, time: ticks / timescale });
      start += length;
      while (!left) left = view.getUint32((time += 8));
      ticks += view.getUint32(time + 4);
      left--;
    }
  }
  if (samples.length !== count) throw new Error("missing samples");
  return samples;
}
function makeBox(type, parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 8);
  const box = new Uint8Array(size);
  new DataView(box.buffer).setUint32(0, size);
  for (let i = 0; i < 4; i++) box[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const part of parts) {
    box.set(part, at);
    at += part.length;
  }
  return box;
}
function words(values) {
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer);
  values.forEach((value, i) => view.setUint32(i * 4, value));
  return bytes;
}

// Returns an equivalent file with its audio and video samples in time order and
// no other tracks, or undefined if the layout is not understood.
export function interleaveMP4(buffer) {
  try {
    const view = new DataView(buffer);
    const top = boxes(view, 0, view.byteLength);
    const moov = top.find((box) => box.type === "moov");
    if (!moov || top.some((box) => box.type === "moof")) return;
    moov.children = moov.children.filter(
      (box) => box.type !== "trak" || PLAYABLE.has(trackKind(view, box)),
    );
    const tracks = moov.children.filter((box) => box.type === "trak");
    if (!tracks.some((trak) => trackKind(view, trak) === "vide")) return;
    const layout = new Map();
    for (const trak of tracks)
      layout.set(
        descend(trak, "mdia", "minf", "stbl"),
        trackSamples(view, trak),
      );
    const ordered = [...layout.values()].flat().sort((a, b) => a.time - b.time);

    const copy = (box) =>
      new Uint8Array(buffer, box.start, box.end - box.start);
    const rebuild = (box) => {
      if (!box.children) return copy(box);
      const samples = layout.get(box);
      if (!samples) return makeBox(box.type, box.children.map(rebuild));
      return makeBox("stbl", [
        ...box.children
          .filter((child) => !["stsc", "stco", "co64"].includes(child.type))
          .map(copy),
        // One sample in every chunk.
        makeBox("stsc", [words([0, 1, 1, 1, 1])]),
        makeBox("stco", [
          words([0, samples.length, ...samples.map((sample) => sample.moved)]),
        ]),
      ]);
    };
    const type = top.filter((box) => box.type === "ftyp").map(copy);
    // The index has the same size whatever offsets it holds.
    let position = type.reduce(
      (sum, part) => sum + part.length,
      rebuild(moov).length + 8,
    );
    for (const sample of ordered) {
      sample.moved = position;
      position += sample.length;
    }
    return new Blob([
      ...type,
      rebuild(moov),
      makeBox(
        "mdat",
        ordered.map(
          ({ start, length }) => new Uint8Array(buffer, start, length),
        ),
      ),
    ]);
  } catch {
    return;
  }
}
