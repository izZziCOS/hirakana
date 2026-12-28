// Turns a downloaded pronunciation into the small MP3 the app plays. Needs ffmpeg and ffprobe.
import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MIN_SECONDS = 0.1;
const MAX_SECONDS = 4;

// The average level of the voice every recording is brought to, in dB below full scale, so none is suddenly louder than
// the last, and the peak it is kept under, as a share of full scale.
const LEVEL = -17;
const PEAK = 0.7;

// Mixed down first: done last, it would raise a stereo recording 3 dB over the level just measured.
const TRIM =
  'aformat=channel_layouts=mono,' +
  'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.03,areverse,' +
  'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.08,areverse';

// Some speakers whistle their s and sh: most of the sound sits in one narrow tone between 5 and 9 kHz, almost as loud as
// the voice, which is a screech on small speakers. Everything over 4.5 kHz is held down whenever it gets that loud; the
// voice below it is left alone.
const SOFTEN_S =
  'acrossover=split=4500:order=4th[voice][s];' +
  '[s]acompressor=threshold=-38dB:ratio=6:attack=1:release=40:knee=4[soft];' +
  '[voice][soft]amix=inputs=2:normalize=0';

const seconds = async (file: string): Promise<number> => {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return Number(stdout.trim());
};

// Trims silence, softens a whistled s, evens out the level, and makes a small mono file. Returns its name, or null if it
// isn't usable.
export async function convert(input: string, folder: string, stem: string): Promise<string | null> {
  const output = join(folder, `${stem}.mp3`);
  const measured = await run('ffmpeg', [
    '-hide_banner',
    '-i',
    input,
    '-af',
    `${TRIM},lowpass=f=4500,volumedetect`,
    '-f',
    'null',
    '-',
  ]);
  const peak = Number(/max_volume: (-?[\d.]+) dB/.exec(measured.stderr)?.[1]);
  const mean = Number(/mean_volume: (-?[\d.]+) dB/.exec(measured.stderr)?.[1]);
  if (!Number.isFinite(peak) || !Number.isFinite(mean) || peak < -40) return null;
  const level = `volume=${(LEVEL - mean).toFixed(1)}dB`;
  const filter = `[0:a]${TRIM},${level},${SOFTEN_S},alimiter=limit=${String(PEAK)}:level=disabled[out]`;
  await run('ffmpeg', [
    ...['-y', '-hide_banner', '-loglevel', 'error', '-i', input],
    ...['-filter_complex', filter, '-map', '[out]'],
    ...['-ac', '1', '-ar', '24000', '-b:a', '48k', '-map_metadata', '-1', '-id3v2_version', '0'],
    output,
  ]);
  const length = await seconds(output);
  if (length < MIN_SECONDS || length > MAX_SECONDS) {
    await rm(output);
    return null;
  }
  return `${stem}.mp3`;
}
