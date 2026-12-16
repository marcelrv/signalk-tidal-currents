"""Write predict.mjs output as S-111-style HDF5 and report the file size.

Not a conformant S-111 writer: it reproduces the HDF5 layout and the bulk
data (float32 speed/direction compound) closely enough to measure sizes;
the full metadata adds a few KB. See docs/s100-design.md.

Usage:  python write.py <outPrefix> <layout> <comp> [--keep]
  layout: time    fixed stations, one group per time step (all stations per group)
          station fixed stations, one group per station (3x larger, do not use)
          grid    regular grid; only for stations that lie on a lattice
  comp:   none | gzip   (gzip = level 6 + shuffle)
Needs numpy and h5py.
"""
import json
import os
import sys
import time

import h5py
import numpy as np

pre, layout, comp = sys.argv[1], sys.argv[2], sys.argv[3]
keep = '--keep' in sys.argv[4:]

m = json.load(open(pre + '.json'))
ns, nt = m['ns'], m['nt']
sp = np.fromfile(pre + '.sp', '<f4').reshape(ns, nt)
dr = np.fromfile(pre + '.dr', '<f4').reshape(ns, nt)
pos = np.fromfile(pre + '.pos', '<f8').reshape(ns, 2)

vt = np.dtype([('surfaceCurrentSpeed', '<f4'), ('surfaceCurrentDirection', '<f4')])
gt = np.dtype([('latitude', '<f8'), ('longitude', '<f8')])
kw = dict(compression='gzip', compression_opts=6, shuffle=True) if comp == 'gzip' else {}
FILL = -9999.0

out = f'{pre}_{layout}_{comp}.h5'
t = time.time()
with h5py.File(out, 'w') as f:
    f.attrs['productSpecification'] = 'INT.IHO.S-111.2.0'
    f.attrs['issueDate'] = '20270101'
    f.attrs['horizontalCRS'] = 4326
    sc = f.create_group('SurfaceCurrent')
    fi = sc.create_group('SurfaceCurrent.01')
    fi.attrs['numberOfTimes'] = nt
    fi.attrs['timeRecordInterval'] = m['stepMin'] * 60

    if layout == 'grid':
        def axis(v):
            # full axis from origin, spacing and extent (not the unique values), so missing rows/columns stay as FILL
            u = np.unique(v)
            keep = np.concatenate(([True], np.diff(u) > 1e-6))
            u = u[keep]
            d = np.diff(u).min() if len(u) > 1 else 1.0
            return u[0], d, int(round((u[-1] - u[0]) / d)) + 1
        la0, dla, nla = axis(pos[:, 0])
        lo0, dlo, nlo = axis(pos[:, 1])
        iy = np.rint((pos[:, 0] - la0) / dla).astype(int)
        ix = np.rint((pos[:, 1] - lo0) / dlo).astype(int)
        sc.attrs['dataCodingFormat'] = 2
        fi.attrs['numPointsLatitudinal'] = nla
        fi.attrs['numPointsLongitudinal'] = nlo
        ck = dict(kw, chunks=(min(nla, 128), min(nlo, 128))) if kw else {}
        for k in range(nt):
            v = np.empty((nla, nlo), vt)
            v['surfaceCurrentSpeed'] = FILL
            v['surfaceCurrentDirection'] = FILL
            v['surfaceCurrentSpeed'][iy, ix] = sp[:, k]
            v['surfaceCurrentDirection'][iy, ix] = dr[:, k]
            fi.create_group(f'Group_{k + 1:03d}').create_dataset('values', data=v, **ck)
    else:
        sc.attrs['dataCodingFormat'] = 1
        fi.attrs['numberOfStations'] = ns
        g = np.empty(ns, gt)
        g['latitude'] = pos[:, 0]
        g['longitude'] = pos[:, 1]
        fi.create_group('Positioning').create_dataset('geometryValues', data=g, **kw)
        if layout == 'time':
            for k in range(nt):
                v = np.empty(ns, vt)
                v['surfaceCurrentSpeed'] = sp[:, k]
                v['surfaceCurrentDirection'] = dr[:, k]
                fi.create_group(f'Group_{k + 1:03d}').create_dataset('values', data=v, **kw)
        elif layout == 'station':
            for i in range(ns):
                v = np.empty(nt, vt)
                v['surfaceCurrentSpeed'] = sp[i]
                v['surfaceCurrentDirection'] = dr[i]
                gr = fi.create_group(f'Group_{i + 1:06d}')
                gr.attrs['stationIdentification'] = f's{i}'
                gr.attrs['numberOfTimes'] = nt
                gr.create_dataset('values', data=v, **kw)
        else:
            sys.exit(f'unknown layout {layout}')

sz = os.path.getsize(out) / 1e6
if not keep:
    os.remove(out)
print(f'{pre} {layout} {comp}: stations={ns} steps={nt} raw={ns * nt * 8 / 1e6:.1f} MB '
      f'file={sz:.1f} MB ({time.time() - t:.0f}s)')
