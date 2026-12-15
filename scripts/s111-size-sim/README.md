# S-111 size simulation

Throwaway measurement tooling behind the size figures in
[`docs/s100-design.md`](../../docs/s100-design.md). Not part of the plugin
package. Keep it until the real writer (`@dirkwa/s-100`) exists, then
re-measure with that and compare.

```sh
npm run build
python3 -m venv /tmp/s111venv && /tmp/s111venv/bin/pip install h5py numpy

# whole region, 7 days at 30 min
node --max-old-space-size=8000 scripts/s111-size-sim/predict.mjs \
  ../router-data/regions/pacific_asia/ptc_philippines_indonesia.utcef /tmp/phil 7 30
/tmp/s111venv/bin/python scripts/s111-size-sim/write.py /tmp/phil time gzip
/tmp/s111venv/bin/python scripts/s111-size-sim/write.py /tmp/phil grid gzip

# 4x4 degree area around a vessel
node scripts/s111-size-sim/predict.mjs \
  ../router-data/regions/pacific_asia/ptc_philippines_indonesia.utcef /tmp/phil4 7 30 122,8,126,12
/tmp/s111venv/bin/python scripts/s111-size-sim/write.py /tmp/phil4 grid gzip
```

Write the intermediate files outside the repo (they are hundreds of MB for
whole regions). `write.py --keep` leaves the `.h5` for inspection.
