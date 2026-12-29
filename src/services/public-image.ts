import type { Env } from "../types/env";

// Keep encoded pixels, never a private image's EXIF, XMP, comments, thumbnails
// or trailing files. Unknown containers need a fresh encode, never a raw copy.
export class UnsafeImage extends Error {
  readonly status = 415;
  constructor() { super("Unsupported content type"); }
}

function requireBytes(condition: boolean) {
  if (!condition) throw new UnsafeImage();
}

const text = (bytes: Uint8Array, offset: number, length: number) =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));

// A minimal replacement for EXIF on phone pictures that rely on orientation.
// No offsets or values from other directories survive.
function orientation(app1: Uint8Array) {
  if (app1.length < 14 || text(app1, 0, 6) !== "Exif\0\0") return null;
  const exif = new DataView(app1.buffer, app1.byteOffset + 6, app1.byteLength - 6);
  const le = exif.getUint16(0) === 0x4949;
  const start = exif.getUint32(4, le);
  if (start + 2 > exif.byteLength) return null;
  const count = exif.getUint16(start, le);
  for (let i = 0, at = start + 2; i < count && at + 12 <= exif.byteLength; i++, at += 12) {
    if (exif.getUint16(at, le) !== 0x112) continue;
    const value = exif.getUint16(at + 8, le);
    if (value >= 2 && value <= 8) return new Uint8Array([
      255, 225, 0, 34, 69, 120, 105, 102, 0, 0, 73, 73, 42, 0, 8, 0, 0, 0,
      1, 0, 18, 1, 3, 0, 1, 0, 0, 0, value, 0, 0, 0, 0, 0, 0, 0,
    ]);
    break;
  }
  return null;
}

function jpeg(bytes: Uint8Array, view: DataView) {
  const out = new Uint8Array(bytes.length);
  out.set(bytes.subarray(0, 2));
  let written = 2, at = 2;
  while (at < bytes.length) {
    const start = at;
    requireBytes(bytes[at++] === 255);
    while (bytes[at] === 255) at++;
    const marker = bytes[at++];
    if (marker === 0xd9) {
      out.set([255, marker], written);
      return out.subarray(0, written + 2);
    }
    requireBytes(at + 2 <= bytes.length);
    const size = view.getUint16(at);
    requireBytes(size >= 2 && at + size <= bytes.length);
    at += size;
    if (marker === 0xe1) {
      const replacement = orientation(bytes.subarray(at - size + 2, at));
      if (replacement) {
        out.set(replacement, written);
        written += replacement.length;
      }
    }
    if (marker >= 0xe0 && marker <= 0xef || marker === 0xfe) continue;
    if (marker === 0xda) {
      // A progressive JPEG may have metadata between scans. Skip stuffed
      // bytes and restart markers, then resume inspecting segments.
      while (at < bytes.length) {
        if (bytes[at++] !== 255) continue;
        const next = bytes[at];
        if (next === 0 || next >= 0xd0 && next <= 0xd7) at++;
        else { at--; break; }
      }
    }
    out.set(bytes.subarray(start, at), written);
    written += at - start;
  }
  throw new UnsafeImage();
}

function chunks(bytes: Uint8Array, view: DataView, png: boolean) {
  const keep = png ? ["IHDR", "PLTE", "IDAT", "tRNS", "gAMA", "sRGB", "cHRM", "acTL", "fcTL", "fdAT", "IEND"]
    : ["VP8X", "VP8 ", "VP8L", "ALPH", "ANIM", "ANMF"];
  const out = new Uint8Array(bytes.length);
  let at = png ? 8 : 12, written = at;
  out.set(bytes.subarray(0, at));
  const end = png ? bytes.length : view.getUint32(4, true) + 8;
  requireBytes(end <= bytes.length);
  while (at < end) {
    requireBytes(at + 8 <= end);
    const size = view.getUint32(at + (png ? 0 : 4), !png);
    const kind = text(bytes, at + (png ? 4 : 0), 4);
    const next = at + size + (png ? 12 : 8 + size % 2);
    requireBytes(next <= end);
    if (keep.includes(kind)) {
      out.set(bytes.subarray(at, next), written);
      if (kind === "VP8X") out[written + 8] &= ~0x2c; // clear ICC, EXIF and XMP flags
      written += next - at;
    }
    if (kind === "IEND") return out.subarray(0, written);
    at = next;
  }
  requireBytes(!png && written > 12);
  new DataView(out.buffer).setUint32(4, written - 8, true);
  return out.subarray(0, written);
}

function gif(bytes: Uint8Array) {
  const palette = (flags: number) => (flags & 128) ? 6 << (flags & 7) : 0;
  const out = new Uint8Array(bytes.length);
  let at = 13 + palette(bytes[10]), written = at;
  out.set(bytes.subarray(0, at));
  while (at < bytes.length) {
    const start = at;
    const marker = bytes[at++];
    if (marker === 0x3b) {
      out[written++] = marker;
      return out.subarray(0, written);
    }
    let keep = true;
    if (marker === 0x2c) at += 10 + palette(bytes[at + 8]);
    else {
      requireBytes(marker === 0x21);
      const extension = bytes[at++];
      keep = extension === 0xf9 || (extension === 0xff && text(bytes, at + 1, 11) === "NETSCAPE2.0");
    }
    while (at < bytes.length && bytes[at]) at += bytes[at] + 1;
    requireBytes(at++ < bytes.length);
    if (keep) {
      out.set(bytes.subarray(start, at), written);
      written += at - start;
    }
  }
  throw new UnsafeImage();
}

export function stripped(data: ArrayBuffer) {
  const bytes = new Uint8Array(data);
  const view = new DataView(data);
  if (bytes[0] === 255 && bytes[1] === 216) return { data: jpeg(bytes, view), contentType: "image/jpeg" };
  if (text(bytes, 0, 8) === "\x89PNG\r\n\x1a\n") return { data: chunks(bytes, view, true), contentType: "image/png" };
  if (text(bytes, 0, 4) === "RIFF" && text(bytes, 8, 4) === "WEBP") return { data: chunks(bytes, view, false), contentType: "image/webp" };
  if (["GIF87a", "GIF89a"].includes(text(bytes, 0, 6))) return { data: gif(bytes), contentType: "image/gif" };
  throw new UnsafeImage();
}

export async function publicImage(env: Env, original: R2ObjectBody) {
  const data = await original.arrayBuffer();
  if (env.IMAGES && text(new Uint8Array(data), 4, 4) === "ftyp") {
    // HEIC, HEIF and AVIF store metadata in separately referenced extents.
    const result = await env.IMAGES.input(new Response(data).body!).output({ format: "image/webp", quality: 95 });
    return stripped(await result.response().arrayBuffer());
  }
  return stripped(data);
}
