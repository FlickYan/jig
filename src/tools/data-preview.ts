// Scientific data inspectors for read_file (M34, M39): parses NumPy .npy/.npz headers, Apache Parquet
// Thrift Compact footers, bounded streaming .gz text/binary previews, and paginated .csv/.tsv/.jsonl
// table summaries with zero external dependencies and bounded memory.

import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import { createGunzip, inflateRawSync } from "node:zlib";

const NPY_MAGIC = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]); // \x93NUMPY
const PARQUET_MAGIC = Buffer.from("PAR1", "ascii");
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;
const MAX_NPY_READ = 65_536; // 64 KiB cap: inspect header + sample values without loading GB arrays
const MAX_PARQUET_FOOTER = 4 * 1024 * 1024; // 4 MiB footer ceiling
const MAX_GZ_PREVIEW_BYTES = 65_536; // stream at most 64 KiB decompressed from arbitrarily large .gz files
const MAX_GZ_PREVIEW_LINES = 40;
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

const PARQUET_TYPES = ["BOOLEAN", "INT32", "INT64", "INT96", "FLOAT", "DOUBLE", "BYTE_ARRAY", "FIXED_LEN_BYTE_ARRAY"];
const PARQUET_CONVERTED: Record<number, string> = {
  0: "UTF8",
  1: "MAP",
  3: "LIST",
  5: "DECIMAL",
  6: "DATE",
  7: "TIME_MILLIS",
  8: "TIME_MICROS",
  9: "TIMESTAMP_MILLIS",
  10: "TIMESTAMP_MICROS",
  11: "UINT_8",
  12: "UINT_16",
  13: "UINT_32",
  14: "UINT_64",
  15: "INT_8",
  16: "INT_16",
  17: "INT_32",
  18: "INT_64",
  19: "JSON",
  20: "BSON",
};
const PARQUET_CODECS = ["UNCOMPRESSED", "SNAPPY", "GZIP", "LZO", "BROTLI", "LZ4", "ZSTD", "LZ4_RAW"];

/** Minimal, bounds-checked Apache Thrift Compact Protocol reader for Parquet FileMetaData footers. */
class ThriftCompactReader {
  private readonly buf: Buffer;
  private pos = 0;

  constructor(buf: Buffer) {
    this.buf = buf;
  }

  private readByte(): number {
    if (this.pos >= this.buf.length) throw new RangeError("unexpected EOF in Parquet footer");
    return this.buf[this.pos++];
  }

  readVarint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      const b = this.readByte();
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new RangeError("varint overflow");
  }

  readZigZag(): bigint {
    const n = this.readVarint();
    return (n >> 1n) ^ -(n & 1n);
  }

  readString(): string {
    const len = Number(this.readVarint());
    if (len < 0 || this.pos + len > this.buf.length) throw new RangeError("invalid string length");
    const out = this.buf.subarray(this.pos, this.pos + len).toString("utf8");
    this.pos += len;
    return out;
  }

  readListHeader(): { elemType: number; size: number } {
    const b = this.readByte();
    const elemType = b & 0x0f;
    let size = (b >> 4) & 0x0f;
    if (size === 15) size = Number(this.readVarint());
    return { elemType, size };
  }

  readFields(onField: (fieldId: number, type: number) => boolean): void {
    let lastId = 0;
    for (;;) {
      const b = this.readByte();
      if (b === 0) return;
      const type = b & 0x0f;
      const delta = (b >> 4) & 0x0f;
      const fieldId = delta !== 0 ? lastId + delta : Number(this.readZigZag());
      lastId = fieldId;
      if (!onField(fieldId, type)) this.skip(type);
    }
  }

  skip(type: number): void {
    switch (type) {
      case 1:
      case 2:
        return; // inline bool
      case 3:
        this.readByte();
        return;
      case 4:
      case 5:
      case 6:
        this.readVarint();
        return;
      case 7:
        if (this.pos + 8 > this.buf.length) throw new RangeError("EOF skipping double");
        this.pos += 8;
        return;
      case 8: {
        const len = Number(this.readVarint());
        if (len < 0 || this.pos + len > this.buf.length) throw new RangeError("EOF skipping binary");
        this.pos += len;
        return;
      }
      case 9:
      case 10: {
        const { elemType, size } = this.readListHeader();
        for (let i = 0; i < size; i++) this.skip(elemType);
        return;
      }
      case 11: {
        const size = Number(this.readVarint());
        if (size === 0) return;
        const types = this.readByte();
        const kType = (types >> 4) & 0x0f;
        const vType = types & 0x0f;
        for (let i = 0; i < size; i++) {
          this.skip(kType);
          this.skip(vType);
        }
        return;
      }
      case 12:
        this.readFields(() => false);
        return;
      case 13:
        if (this.pos + 16 > this.buf.length) throw new RangeError("EOF skipping uuid");
        this.pos += 16;
        return;
      default:
        throw new RangeError(`unknown Thrift compact type ${type}`);
    }
  }
}

export interface ParquetMetadata {
  version: number;
  numRows: bigint;
  rowGroups: number;
  columns: { name: string; type: string; converted?: string }[];
  codec?: string;
  createdBy?: string;
}

/** Parses an Apache Parquet Thrift Compact FileMetaData footer buffer. */
export function parseParquetFooter(footer: Buffer): ParquetMetadata | undefined {
  try {
    const r = new ThriftCompactReader(footer);
    let version = 1;
    let numRows = 0n;
    let rowGroups = 0;
    let codec: string | undefined;
    let createdBy: string | undefined;
    const columns: { name: string; type: string; converted?: string }[] = [];

    r.readFields((fieldId, type) => {
      if (fieldId === 1 && type === 5) {
        version = Number(r.readZigZag());
        return true;
      }
      if (fieldId === 2 && type === 9) {
        const { size } = r.readListHeader();
        for (let i = 0; i < size; i++) {
          let name = "";
          let physType: number | undefined;
          let numChildren: number | undefined;
          let converted: number | undefined;
          r.readFields((fid, ftype) => {
            if (fid === 1 && ftype === 5) {
              physType = Number(r.readZigZag());
              return true;
            }
            if (fid === 4 && ftype === 8) {
              name = r.readString();
              return true;
            }
            if (fid === 5 && ftype === 5) {
              numChildren = Number(r.readZigZag());
              return true;
            }
            if (fid === 6 && ftype === 5) {
              converted = Number(r.readZigZag());
              return true;
            }
            return false;
          });
          // Leaf columns have a physical type and no children.
          if (numChildren === undefined && physType !== undefined) {
            columns.push({
              name,
              type: PARQUET_TYPES[physType] ?? `TYPE_${physType}`,
              ...(converted !== undefined && PARQUET_CONVERTED[converted] ? { converted: PARQUET_CONVERTED[converted] } : {}),
            });
          }
        }
        return true;
      }
      if (fieldId === 3 && type === 6) {
        numRows = r.readZigZag();
        return true;
      }
      if (fieldId === 4 && type === 9) {
        const { size } = r.readListHeader();
        rowGroups = size;
        for (let i = 0; i < size; i++) {
          r.readFields((rgField, rgType) => {
            if (rgField === 1 && rgType === 9 && codec === undefined) {
              const cols = r.readListHeader();
              for (let c = 0; c < cols.size; c++) {
                r.readFields((ccField, ccType) => {
                  if (ccField === 3 && ccType === 12 && codec === undefined) {
                    r.readFields((mField, mType) => {
                      if (mField === 4 && mType === 5) {
                        const id = Number(r.readZigZag());
                        codec = PARQUET_CODECS[id];
                        return true;
                      }
                      return false;
                    });
                    return true;
                  }
                  return false;
                });
              }
              return true;
            }
            return false;
          });
        }
        return true;
      }
      if (fieldId === 6 && type === 8) {
        createdBy = r.readString();
        return true;
      }
      return false;
    });
    return { version, numRows, rowGroups, columns, ...(codec && { codec }), ...(createdBy && { createdBy }) };
  } catch {
    return undefined;
  }
}

async function inspectParquet(file: string, displayPath: string, fileSize: number): Promise<string | undefined> {
  if (fileSize < 12) return undefined;
  const handle = await open(file);
  try {
    const head = Buffer.alloc(4);
    const tail = Buffer.alloc(8);
    const h = await handle.read(head, 0, 4, 0);
    const t = await handle.read(tail, 0, 8, fileSize - 8);
    if (h.bytesRead < 4 || t.bytesRead < 8) return undefined;
    if (!head.equals(PARQUET_MAGIC) || !tail.subarray(4, 8).equals(PARQUET_MAGIC)) return undefined;
    const footerLen = tail.readUInt32LE(0);
    if (footerLen === 0 || footerLen > MAX_PARQUET_FOOTER || footerLen + 12 > fileSize) return undefined;
    const footer = Buffer.alloc(footerLen);
    const got = await handle.read(footer, 0, footerLen, fileSize - 8 - footerLen);
    if (got.bytesRead < footerLen) return undefined;
    const meta = parseParquetFooter(footer);
    if (!meta) return undefined;
    const rowsStr = meta.numRows <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(meta.numRows).toLocaleString("en-US") : meta.numRows.toString();
    const shownCols = meta.columns.slice(0, 20).map((c) => `${c.name} (${c.converted ? `${c.type}/${c.converted}` : c.type})`);
    const more = meta.columns.length > 20 ? `, +${meta.columns.length - 20} more` : "";
    const lines = [
      `[Parquet file: ${displayPath}]`,
      `rows: ${rowsStr}  row_groups: ${meta.rowGroups}  columns: ${meta.columns.length}${meta.codec ? `  codec: ${meta.codec}` : ""}  size: ${formatBytes(fileSize)}`,
      ...(shownCols.length ? [`schema: ${shownCols.join(", ")}${more}`] : []),
      ...(meta.createdBy ? [`created_by: ${meta.createdBy.slice(0, 120)}`] : []),
      "(Binary Parquet file inspected by read_file. Use python/bash with pyarrow/duckdb/pandas to query it.)",
    ];
    return lines.join("\n");
  } finally {
    await handle.close();
  }
}

/** Reads optional gzip FNAME header string (e.g. "records.csv" inside "records.csv.gz"). */
function parseGzipName(header: Buffer): string | undefined {
  if (header.length < 10 || header[0] !== 0x1f || header[1] !== 0x8b || header[2] !== 8) return undefined;
  const flg = header[3];
  let pos = 10;
  if (flg & 0x04) {
    if (pos + 2 > header.length) return undefined;
    const xlen = header.readUInt16LE(pos);
    pos += 2 + xlen;
  }
  if (flg & 0x08) {
    const end = header.indexOf(0, pos);
    if (end !== -1) return header.subarray(pos, end).toString("latin1");
  }
  return undefined;
}

async function inspectGzip(file: string, displayPath: string, fileSize: number): Promise<string | undefined> {
  if (fileSize < 18) return undefined;
  const handle = await open(file);
  let innerName: string | undefined;
  try {
    const hdr = Buffer.alloc(Math.min(fileSize, 256));
    const got = await handle.read(hdr, 0, hdr.length, 0);
    if (got.bytesRead < 10 || hdr[0] !== 0x1f || hdr[1] !== 0x8b || hdr[2] !== 8) return undefined;
    innerName = parseGzipName(hdr.subarray(0, got.bytesRead));
  } finally {
    await handle.close();
  }

  const { buf, truncated } = await new Promise<{ buf: Buffer; truncated: boolean }>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let cut = false;
    let settled = false;
    const src = createReadStream(file);
    const gunzip = createGunzip();
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      src.destroy();
      gunzip.destroy();
      if (err) reject(err);
      else resolve({ buf: Buffer.concat(chunks), truncated: cut });
    };
    gunzip.on("data", (chunk: Buffer) => {
      const remaining = MAX_GZ_PREVIEW_BYTES - total;
      if (chunk.length >= remaining) {
        chunks.push(chunk.subarray(0, remaining));
        total += remaining;
        cut = true;
        finish();
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    gunzip.on("end", () => finish());
    gunzip.on("error", (err) => finish(cut ? undefined : err));
    src.on("error", (err) => finish(cut ? undefined : err));
    src.pipe(gunzip);
  }).catch(() => ({ buf: Buffer.alloc(0), truncated: false }));

  if (buf.length === 0) return undefined;
  const label = innerName ? `${displayPath} -> ${innerName}` : displayPath;
  const isTarGz = displayPath.toLowerCase().endsWith(".tar.gz") || displayPath.toLowerCase().endsWith(".tgz");
  if (isTarGz || buf.subarray(0, 8192).includes(0)) {
    const hint = isTarGz ? "Use tar -tzf in bash to list archive contents." : "Use gzip -dc / python gzip in bash to inspect it.";
    return `[Gzip binary file: ${label}]\ncompressed: ${formatBytes(fileSize)}  decompressed preview: binary (${truncated ? `>${formatBytes(buf.length)}` : formatBytes(buf.length)})\n(${hint})`;
  }

  // Drop any incomplete trailing UTF-8 sequence when truncated at the 64 KiB boundary.
  let safeEnd = buf.length;
  if (truncated) {
    let i = buf.length - 1;
    while (i >= Math.max(0, buf.length - 4) && (buf[i] & 0xc0) === 0x80) i--;
    if (i >= 0 && buf[i] >= 0xc0) safeEnd = i;
  }
  const text = buf.subarray(0, safeEnd).toString("utf8");
  const allLines = text.split("\n");
  if (allLines.at(-1) === "") allLines.pop();
  const shown = allLines.slice(0, MAX_GZ_PREVIEW_LINES);
  const numbered = shown.map((line, idx) => `${String(idx + 1).padStart(6)}\t${line.endsWith("\r") ? line.slice(0, -1) : line}`);
  const countDesc = truncated ? `first ${shown.length} lines of >${allLines.length} (preview capped at ${formatBytes(MAX_GZ_PREVIEW_BYTES)})` : `${shown.length} of ${allLines.length} lines`;
  const innerPath = innerName || displayPath.slice(0, -3);
  const tableNote = tabularSummaryNote(innerPath, numbered.join("\n"), allLines.length, !truncated);
  return [
    `[Gzip text preview: ${label}] (compressed ${formatBytes(fileSize)}, ${countDesc})`,
    ...numbered,
    ...(tableNote ? [tableNote] : []),
    "(Gzip-compressed file previewed by read_file. Use gzip -dc / python gzip in bash to process the full stream.)",
  ].join("\n");
}

/**
 * Inspects scientific binary data files (.npy / .npz / .parquet / .gz) when read_file encounters them
 * instead of failing with "looks like a binary file". Returns undefined for non-matching files.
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
  if (ext === ".parquet") {
    return inspectParquet(file, displayPath, fileSize);
  }
  if (ext === ".gz" || ext === ".tgz") {
    return inspectGzip(file, displayPath, fileSize);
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
