// Scientific data inspectors for read_file (M34): parses NumPy .npy/.npz headers and summarises
// paginated .csv/.tsv tables with zero external dependencies and bounded memory.

import { open } from "node:fs/promises";
import { extname } from "node:path";
import { inflateRawSync } from "node:zlib";

const NPY_MAGIC = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]); // \x93NUMPY
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;
const MAX_NPY_READ = 65_536; // 64 KiB cap: inspect header + sample values without loading GB arrays
const MAX_NPZ_MEMBERS = 40;
const MAX_NPZ_INFLATE_BYTES = 16_384; // only decompress enough of each .npz entry to read its .npy header

export interface NpyHeader {
  major: number;
  minor: number;
  descr: string;
  fortranOrder: boolean;
  shape: number[];
  dataOffset: number;
}

/** Parses a NumPy .npy v1/v2/v3 header from the leading bytes of a file or archive member. */
export function parseNpyHeader(buf: Buffer): NpyHeader | undefined {
  if (buf.length < 10 || !buf.subarray(0, 6).equals(NPY_MAGIC)) return undefined;
  const major = buf[6];
  const minor = buf[7];
  let headerLen: number;
  let headerStart: number;
  if (major === 1) {
    headerLen = buf.readUInt16LE(8);
    headerStart = 10;
  } else if (major === 2 || major === 3) {
    if (buf.length < 12) return undefined;
    headerLen = buf.readUInt32LE(8);
    headerStart = 12;
  } else {
    return undefined;
  }
  if (headerStart + headerLen > buf.length) return undefined;
  const raw = buf.subarray(headerStart, headerStart + headerLen).toString(major === 3 ? "utf8" : "latin1").trim();
  const descrMatch = /['"]descr['"]\s*:\s*['"]([^'"]+)['"]/.exec(raw);
  const fortranMatch = /['"]fortran_order['"]\s*:\s*(True|False)/.exec(raw);
  const shapeMatch = /['"]shape['"]\s*:\s*\(([^)]*)\)/.exec(raw);
  if (!descrMatch || !fortranMatch || !shapeMatch) return undefined;
  const shape = shapeMatch[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => Number(part));
  if (shape.some((dim) => !Number.isInteger(dim) || dim < 0)) return undefined;
  return {
    major,
    minor,
    descr: descrMatch[1],
    fortranOrder: fortranMatch[1] === "True",
    shape,
    dataOffset: headerStart + headerLen,
  };
}

interface ScalarReader {
  bytes: number;
  read(buf: Buffer, offset: number): number;
}

function scalarReader(descr: string): ScalarReader | undefined {
  switch (descr) {
    case "<f8":
      return { bytes: 8, read: (b, o) => b.readDoubleLE(o) };
    case ">f8":
      return { bytes: 8, read: (b, o) => b.readDoubleBE(o) };
    case "<f4":
      return { bytes: 4, read: (b, o) => b.readFloatLE(o) };
    case ">f4":
      return { bytes: 4, read: (b, o) => b.readFloatBE(o) };
    case "<i4":
      return { bytes: 4, read: (b, o) => b.readInt32LE(o) };
    case ">i4":
      return { bytes: 4, read: (b, o) => b.readInt32BE(o) };
    case "<u4":
      return { bytes: 4, read: (b, o) => b.readUInt32LE(o) };
    case ">u4":
      return { bytes: 4, read: (b, o) => b.readUInt32BE(o) };
    case "<i2":
      return { bytes: 2, read: (b, o) => b.readInt16LE(o) };
    case ">i2":
      return { bytes: 2, read: (b, o) => b.readInt16BE(o) };
    case "<u2":
      return { bytes: 2, read: (b, o) => b.readUInt16LE(o) };
    case ">u2":
      return { bytes: 2, read: (b, o) => b.readUInt16BE(o) };
    case "<i8":
      return { bytes: 8, read: (b, o) => Number(b.readBigInt64LE(o)) };
    case ">i8":
      return { bytes: 8, read: (b, o) => Number(b.readBigInt64BE(o)) };
    case "<u8":
      return { bytes: 8, read: (b, o) => Number(b.readBigUInt64LE(o)) };
    case ">u8":
      return { bytes: 8, read: (b, o) => Number(b.readBigUInt64BE(o)) };
    case "|i1":
    case "<i1":
      return { bytes: 1, read: (b, o) => b.readInt8(o) };
    case "|u1":
    case "<u1":
    case "|b1":
      return { bytes: 1, read: (b, o) => b.readUInt8(o) };
    default:
      return undefined;
  }
}

function formatNum(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value) && Math.abs(value) < 1e12) return String(value);
  return Number(value.toPrecision(6)).toString();
}

function elementCount(shape: number[]): number {
  return shape.reduce((acc, dim) => acc * dim, 1);
}

/** Summarises a .npy buffer (leading bytes + total file size). */
export function formatNpySummary(path: string, buf: Buffer, fileSize: number): string | undefined {
  const hdr = parseNpyHeader(buf);
  if (!hdr) return undefined;
  const total = elementCount(hdr.shape);
  const shapeText = `(${hdr.shape.join(", ")}${hdr.shape.length === 1 ? "," : ""})`;
  const lines = [
    `[NumPy .npy array: ${path}]`,
    `shape: ${shapeText}  elements: ${total.toLocaleString("en-US")}  dtype: ${hdr.descr}  order: ${hdr.fortranOrder ? "F" : "C"}  size: ${formatBytes(fileSize)}`,
  ];
  const reader = scalarReader(hdr.descr);
  if (reader && total > 0) {
    const avail = Math.min(total, Math.floor((buf.length - hdr.dataOffset) / reader.bytes));
    if (avail > 0) {
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      let finite = 0;
      let nans = 0;
      let infs = 0;
      const head: string[] = [];
      for (let i = 0; i < avail; i++) {
        const val = reader.read(buf, hdr.dataOffset + i * reader.bytes);
        if (i < 8) head.push(hdr.descr === "|b1" ? (val ? "True" : "False") : formatNum(val));
        if (Number.isNaN(val)) nans++;
        else if (!Number.isFinite(val)) infs++;
        else {
          if (val < min) min = val;
          if (val > max) max = val;
          sum += val;
          finite++;
        }
      }
      const scope = avail === total ? "all" : `first ${avail.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`;
      const stats = finite > 0 ? `min=${formatNum(min)}  max=${formatNum(max)}  mean=${formatNum(sum / finite)}` : "no finite values";
      const anomalies = [nans ? `NaN=${nans}` : "", infs ? `Inf=${infs}` : ""].filter(Boolean).join("  ");
      lines.push(`stats (${scope}): ${stats}${anomalies ? `  ${anomalies}` : ""}`);
      lines.push(`head: [${head.join(", ")}${total > head.length ? ", ..." : ""}]`);
    }
  }
  lines.push("(Binary NumPy array inspected by read_file. Use python/bash to slice or transform it.)");
  return lines.join("\n");
}

interface ZipEntry {
  name: string;
  method: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
}

/** Reads ZIP central directory entries from the tail of a .npz archive (bounded to 64 KiB tail). */
async function readZipEntries(file: string, fileSize: number): Promise<ZipEntry[] | undefined> {
  if (fileSize < 22) return undefined;
  const tailSize = Math.min(fileSize, 65_557);
  const handle = await open(file);
  try {
    const tail = Buffer.alloc(tailSize);
    await handle.read(tail, 0, tailSize, fileSize - tailSize);
    let eocdPos = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === ZIP_EOCD_SIG) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) return undefined;
    const totalEntries = tail.readUInt16LE(eocdPos + 10);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);
    if (cdOffset + cdSize > fileSize || cdSize > 4 * 1024 * 1024) return undefined;
    const cd = Buffer.alloc(cdSize);
    await handle.read(cd, 0, cdSize, cdOffset);
    const entries: ZipEntry[] = [];
    let pos = 0;
    while (pos + 46 <= cd.length && entries.length < totalEntries) {
      if (cd.readUInt32LE(pos) !== ZIP_CEN_SIG) break;
      const method = cd.readUInt16LE(pos + 10);
      const compSize = cd.readUInt32LE(pos + 20);
      const uncompSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const localOffset = cd.readUInt32LE(pos + 42);
      const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
      entries.push({ name, method, compSize, uncompSize, localOffset });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } finally {
    await handle.close();
  }
}

async function inspectNpz(file: string, displayPath: string, fileSize: number): Promise<string | undefined> {
  const entries = await readZipEntries(file, fileSize);
  if (!entries || entries.length === 0) return undefined;
  const lines = [`[NumPy .npz archive: ${displayPath}] (${entries.length} member${entries.length === 1 ? "" : "s"}, ${formatBytes(fileSize)})`];
  const handle = await open(file);
  try {
    for (const entry of entries.slice(0, MAX_NPZ_MEMBERS)) {
      let detail = formatBytes(entry.uncompSize);
      if (entry.name.endsWith(".npy") && (entry.method === 0 || entry.method === 8) && entry.compSize <= 4 * 1024 * 1024) {
        const loc = Buffer.alloc(30);
        const { bytesRead } = await handle.read(loc, 0, 30, entry.localOffset);
        if (bytesRead === 30 && loc.readUInt32LE(0) === ZIP_LOC_SIG) {
          const nameLen = loc.readUInt16LE(26);
          const extraLen = loc.readUInt16LE(28);
          const dataStart = entry.localOffset + 30 + nameLen + extraLen;
          if (entry.method === 0) {
            const take = Math.min(entry.uncompSize, 4096);
            const raw = Buffer.alloc(take);
            const got = await handle.read(raw, 0, take, dataStart);
            const hdr = parseNpyHeader(raw.subarray(0, got.bytesRead));
            if (hdr) detail = `shape=(${hdr.shape.join(", ")}${hdr.shape.length === 1 ? "," : ""}), dtype=${hdr.descr}, ${formatBytes(entry.uncompSize)}`;
          } else if (entry.compSize <= MAX_NPZ_INFLATE_BYTES) {
            const comp = Buffer.alloc(entry.compSize);
            const got = await handle.read(comp, 0, entry.compSize, dataStart);
            try {
              const raw = inflateRawSync(comp.subarray(0, got.bytesRead));
              const hdr = parseNpyHeader(raw);
              if (hdr) detail = `shape=(${hdr.shape.join(", ")}${hdr.shape.length === 1 ? "," : ""}), dtype=${hdr.descr}, ${formatBytes(entry.uncompSize)}`;
            } catch {
              // Fall back to byte size when an entry is corrupt or truncated.
            }
          }
        }
      }
      lines.push(`  - ${entry.name}: ${detail}`);
    }
    if (entries.length > MAX_NPZ_MEMBERS) lines.push(`  ... (${entries.length - MAX_NPZ_MEMBERS} more members)`);
  } finally {
    await handle.close();
  }
  lines.push("(Binary NumPy archive inspected by read_file. Use python/bash to load specific arrays.)");
  return lines.join("\n");
}

/**
 * Inspects scientific binary data files (.npy / .npz) when read_file encounters them instead of failing
 * with "looks like a binary file". Returns undefined for non-matching files.
 */
export async function inspectBinaryDataFile(file: string, displayPath: string, fileSize: number): Promise<string | undefined> {
  const ext = extname(displayPath).toLowerCase();
  if (ext === ".npy") {
    const handle = await open(file);
    try {
      const take = Math.min(fileSize, MAX_NPY_READ);
      const buf = Buffer.alloc(take);
      const { bytesRead } = await handle.read(buf, 0, take, 0);
      return formatNpySummary(displayPath, buf.subarray(0, bytesRead), fileSize);
    } finally {
      await handle.close();
    }
  }
  if (ext === ".npz") {
    return inspectNpz(file, displayPath, fileSize);
  }
  return undefined;
}

/**
 * Compact schema footer for paginated .csv / .tsv tables and .jsonl / .ndjson record streams: extracts
 * column/key names and basic type signals from the page already read, without altering numbered lines.
 */
export function tabularSummaryNote(displayPath: string, pageText: string, totalLines: number, counted: boolean): string | undefined {
  const ext = extname(displayPath).toLowerCase();
  if (ext === ".jsonl" || ext === ".ndjson") {
    return jsonlSummaryNote(pageText, totalLines, counted);
  }
  if (ext !== ".csv" && ext !== ".tsv") return undefined;
  const sep = ext === ".tsv" ? "\t" : ",";
  const lines = pageText
    .split("\n")
    .filter(Boolean)
    .map((line) => line.replace(/^\s*\d+\t/, ""));
  if (lines.length < 2) return undefined;
  const header = splitDelimited(lines[0], sep);
  if (header.length < 2) return undefined;
  const sampleRows = lines.slice(1, 21).map((line) => splitDelimited(line, sep));
  const cols = header.slice(0, 12).map((name, idx) => {
    const vals = sampleRows.map((row) => row[idx]?.trim() ?? "").filter(Boolean);
    const numeric = vals.length > 0 && vals.every((v) => /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(v));
    return `${name.trim() || `col${idx}`}${numeric ? ":num" : ""}`;
  });
  const more = header.length > 12 ? `, +${header.length - 12} more` : "";
  const rowCount = counted ? `${Math.max(0, totalLines - 1)} data rows` : `at least ${Math.max(0, totalLines - 1)} rows`;
  return `(Table summary: ${header.length} columns [${cols.join(", ")}${more}], ${rowCount}. Use python/bash for full aggregations.)`;
}

function jsonlSummaryNote(pageText: string, totalLines: number, counted: boolean): string | undefined {
  const lines = pageText
    .split("\n")
    .map((line) => line.replace(/^\s*\d+\t/, "").trim())
    .filter(Boolean)
    .slice(0, 30);
  if (lines.length === 0) return undefined;
  const keyTypes = new Map<string, Set<string>>();
  let objects = 0;
  let malformed = 0;
  for (const line of lines) {
    if (line.endsWith("… [line truncated]")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        objects++;
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const types = keyTypes.get(k) ?? new Set<string>();
          types.add(v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
          keyTypes.set(k, types);
        }
      }
    } catch {
      malformed++;
    }
  }
  if (objects === 0 && malformed === 0) return undefined;
  const keys = [...keyTypes.entries()].slice(0, 12).map(([k, types]) => {
    const nonNull = [...types].filter((t) => t !== "null");
    return nonNull.length === 1 && nonNull[0] !== "string" ? `${k}:${nonNull[0]}` : k;
  });
  const more = keyTypes.size > 12 ? `, +${keyTypes.size - 12} more` : "";
  const recCount = counted ? `${totalLines} lines` : `at least ${totalLines} lines`;
  const bad = malformed > 0 ? `, ${malformed} malformed in sample` : "";
  return `(JSONL summary: ${recCount}, ${keyTypes.size} keys [${keys.join(", ")}${more}]${bad}. Use python/bash for full aggregations.)`;
}

function splitDelimited(line: string, sep: string): string[] {
  if (sep === "\t") return line.split("\t");
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === sep && !inQuotes) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
