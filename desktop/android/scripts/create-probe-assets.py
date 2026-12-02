"""Create opt-in synthetic probe assets; requires ffmpeg on PATH."""
import base64
import hashlib
import json
import pathlib
import struct
import subprocess
import sys

root = pathlib.Path(__file__).resolve().parents[3]
target = pathlib.Path(sys.argv[1]).resolve()
target.mkdir(parents=True, exist_ok=True)
bank = (root / 'public/audio/mining-kernels.json').read_bytes()
if hashlib.sha256(bank).hexdigest() != '2c837afa6cd75dc0574f92344847d09112825fe88a5712f3940a8cd799279357':
    raise SystemExit('Frozen kernel hash mismatch')
arrays = json.loads(bank)['48000']
with (target / 'kernels.bin').open('wb') as output:
    for text, count in zip(arrays, (1825, 1825, 2546)):
        data = base64.b64decode(text, validate=True)
        if len(data) != count * 4:
            raise SystemExit('Frozen kernel length mismatch')
        output.write(struct.pack('<I', count))
        output.write(data)
for n, hz, rate, channels in ((201, 330, 48000, 2), (202, 440, 44100, 2), (203, 550, 48000, 1)):
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
                    '-i', f'sine=frequency={hz}:sample_rate={rate}:duration=10',
                    '-ac', str(channels), '-c:a', 'flac', str(target / f'{n}.flac')], check=True)
print(f'Created synthetic probe assets in {target}')
