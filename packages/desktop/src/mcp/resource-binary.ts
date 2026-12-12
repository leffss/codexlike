import { inflateSync } from "node:zlib";

/** Validate PNG structure, checksums and decoded scanline bounds before rendering or model input. */
export function validateResourcePng(bytes: Buffer): number {
  const fail = () => {
    throw new Error("二进制 PNG 图片损坏或内容无效");
  };
  if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") fail();
  let offset = 8,
    width = 0,
    height = 0,
    channels = 0,
    depth = 0,
    interlace = 0,
    colorType = 0,
    palette = false,
    dataEnded = false,
    ended = false;
  const data: Buffer[] = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) fail();
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) fail();
    if (data.length && type !== "IDAT") dataEnded = true;
    const payload = bytes.subarray(offset + 8, offset + 8 + length);
    let crc = 0xffffffff;
    for (const byte of bytes.subarray(offset + 4, offset + 8 + length)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++)
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    if ((crc ^ 0xffffffff) >>> 0 !== bytes.readUInt32BE(offset + 8 + length))
      fail();
    if (offset === 8 && type !== "IHDR") fail();
    if (type === "IHDR") {
      if (width || length !== 13) fail();
      width = payload.readUInt32BE(0);
      height = payload.readUInt32BE(4);
      colorType = payload[9]!;
      channels =
        ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[
          payload[9]!
        ] ?? 0;
      depth = payload[8]!;
      interlace = payload[12]!;
      const depths = (
        {
          0: [1, 2, 4, 8, 16],
          2: [8, 16],
          3: [1, 2, 4, 8],
          4: [8, 16],
          6: [8, 16],
        } as Record<number, number[]>
      )[payload[9]!];
      if (
        !width ||
        !height ||
        width * height > 4_000_000 ||
        !channels ||
        !depths?.includes(depth) ||
        payload[10] ||
        payload[11] ||
        interlace > 1
      )
        fail();
    } else if (type === "PLTE") {
      if (
        palette ||
        data.length ||
        !length ||
        length % 3 ||
        length > 768 ||
        colorType === 0 ||
        colorType === 4 ||
        (colorType === 3 && length / 3 > 2 ** depth)
      )
        fail();
      palette = true;
    } else if (type === "IDAT") {
      if (dataEnded || (colorType === 3 && !palette)) fail();
      data.push(payload);
    } else if (type === "IEND") {
      if (length) fail();
      ended = true;
      offset += 12;
      break;
    } else if (type[0] === type[0]?.toUpperCase()) fail();
    offset += 12 + length;
  }
  if (!ended || offset !== bytes.length || !data.length) fail();
  try {
    const passes = interlace
      ? [
          [0, 0, 8, 8],
          [4, 0, 8, 8],
          [0, 4, 4, 8],
          [2, 0, 4, 4],
          [0, 2, 2, 4],
          [1, 0, 2, 2],
          [0, 1, 1, 2],
        ]
      : [[0, 0, 1, 1]];
    const rows = passes.flatMap(([x, y, dx, dy]) => {
      const w = Math.max(0, Math.ceil((width - x!) / dx!)),
        h = Math.max(0, Math.ceil((height - y!) / dy!));
      return w && h
        ? [{ row: Math.ceil((w * channels * depth) / 8) + 1, height: h }]
        : [];
    });
    const total = rows.reduce((n, value) => n + value.row * value.height, 0);
    const decoded = inflateSync(Buffer.concat(data), {
      maxOutputLength: total,
    });
    if (decoded.length !== total) fail();
    let start = 0;
    for (const { row, height: h } of rows)
      for (let y = 0; y < h; y++, start += row) if (decoded[start]! > 4) fail();
  } catch {
    fail();
  }
  // Conservative tile allowance prevents highly compressed, high-resolution PNGs bypassing context limits.
  return 4096 + Math.ceil(width / 256) * Math.ceil(height / 256) * 1024;
}
