// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** Builds `.utcef` containers for the tests. */

import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';

/** CRC-32, to build a spec-valid ZIP. */
function crc32(buf: Buffer): number {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** Minimal ZIP (deflate, or stored) with the given entries in order — a real `.utcef` container. */
export function makeZip(entries: Record<string, string>, deflate = true): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [entryName, content] of Object.entries(entries)) {
    const data = Buffer.from(content, 'utf8');
    const comp = deflate ? zlib.deflateRawSync(data) : data;
    const crc = crc32(data);
    const name = Buffer.from(entryName, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42); // local header offset
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const centralPart = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  const n = Object.keys(entries).length;
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(n, 8); // entries on this disk
  eocd.writeUInt16LE(n, 10); // total entries
  eocd.writeUInt32LE(centralPart.length, 12);
  eocd.writeUInt32LE(offset, 16); // central dir offset
  return Buffer.concat([...locals, centralPart, eocd]);
}

/** A two-node grid document; `edit` changes it. */
export function gridDoc(edit: (doc: any) => void = () => {}): any {
  const doc: any = {
    metadata: { schema_version: '1.2.0', content: 'height_grid', vertical: { chart_datum: 'LAT', datum_method: 'official_grid' } },
    height_grid: {
      grid: { lon0: 4, lat0: 52, dlon: 0.01, dlat: 0.01, nx: 3, ny: 2 },
      units: { height: 'millimeters', phase: 'decidegrees' },
      i: [0, 2],
      j: [0, 1],
      mean_sea_level: [1500, 900],
      constituents: { M2: { amplitude: [1000, 0], phase_g: [900, 0] } },
    },
  };
  edit(doc);
  return doc;
}

export const currentsDoc = (members?: unknown): any => ({
  metadata: { schema_version: members ? '1.2.0' : '1.1.0', title: 'Currents', ...(members ? { members } : {}) },
  dataset: {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'S1',
        geometry: { type: 'Point', coordinates: [4, 52] },
        properties: {
          prediction_method: 'harmonic_constituents_currents',
          harmonic_constituents: { M2: { u_amplitude: 1, u_phase_g: 0, v_amplitude: 0, v_phase_g: 0 } },
        },
      },
    ],
  },
});

/** A combined currents + heights file; `entry` changes the member declaration. */
export function combined(doc: any = gridDoc(), entry: Record<string, unknown> = {}): Buffer {
  const text = JSON.stringify(doc);
  const declared = {
    name: 'a.heights.json',
    content: 'height_grid',
    size_bytes: Buffer.byteLength(text),
    sha256: crypto.createHash('sha256').update(text).digest('hex'),
    ...entry,
  };
  return makeZip({ 'a.json': JSON.stringify(currentsDoc([declared])), 'a.heights.json': text });
}
