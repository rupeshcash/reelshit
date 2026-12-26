"""Offline integration tests with generated video bars and a measurement tone."""

from array import array
import json
from math import sqrt
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

if __package__:
    from .media import build_context, sample
    from .render import probe, render
else:
    from media import build_context, sample
    from render import probe, render


def ffmpeg(*args):
    return subprocess.check_output(["ffmpeg", "-nostdin", "-v", "error", *args])


def colors(path):
    pixels = ffmpeg("-i", path, "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")
    return list(zip(pixels[::3], pixels[1::3], pixels[2::3]))


def samples(path):
    return array("h", ffmpeg("-i", path, "-ac", "1", "-ar", "48000", "-f", "s16le", "-"))


def rms(signal, at):
    start = round(48000 * at)
    values = signal[start:start + 2400]
    return sqrt(sum(v * v for v in values) / len(values))


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
class RenderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="reelshit test ")
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.root = Path(cls.tmp.name)
        media = cls.root / "media"
        media.mkdir()
        ffmpeg("-f", "lavfi", "-i", "color=red:s=160x90:r=24:d=2,"
               "drawbox=x=80:w=80:h=90:t=fill:c=blue,"
               "drawbox=w=160:h=90:t=fill:c=lime:enable='gte(t,1)'",
               "-c:v", "libx264", media / "bars.mp4")
        ffmpeg("-f", "lavfi", "-i", "sine=f=400:d=3", media / "tone.wav")
        ffmpeg("-i", media / "bars.mp4", "-i", media / "tone.wav",
               "-c:v", "copy", "-c:a", "aac", media / "sound.mp4")

    def setUp(self):
        self.shot = dict(src="media/bars.mp4", start=0, end=2, zoom=2, x=0, y=.5,
                         look="natural", volume=1)
        self.cut = dict(width=160, height=90, fps=30, shots=[self.shot], cues=[])
        self.out = self.root / "result.mp4"

    def test_probe_display_and_duration(self):
        silent = probe(self.root / "media/bars.mp4")
        self.assertFalse(silent["audio"])
        self.assertEqual(silent["fps"], 24)
        self.assertEqual(probe(self.root / "media/sound.mp4")["duration"], 2)
        audio = probe(self.root / "media/tone.wav")
        self.assertTrue(audio["audio"])
        self.assertEqual(audio["width"], 0)
        self.assertEqual(audio["duration"], 3)

    def test_context_frames_metadata_and_full_audio(self):
        source = self.root / "media/sound.mp4"
        output = build_context(source, self.root, samples=5, audio=True)
        manifest = json.loads((output / "context.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["source"], source.name)
        self.assertEqual(len(manifest["ffprobe"]["streams"]), 2)
        self.assertEqual(len(manifest["frames"]), 5)
        for i, frame in enumerate(manifest["frames"]):
            self.assertTrue((output / frame["file"]).is_file())
            self.assertAlmostEqual(frame["requested"], (i + .5) * 2 / 5)
            self.assertAlmostEqual(frame["time"], frame["requested"], delta=1 / 24)
        self.assertEqual(len(colors(output / manifest["sheet"])), 1)
        self.assertAlmostEqual(probe(output / manifest["audio"])["duration"], 3, delta=.04)
        second = build_context(source, self.root, samples=1)
        self.assertNotEqual(second, output)
        self.assertFalse((second / "audio.wav").exists())

    def test_context_requires_local_video_and_requested_sound(self):
        with self.assertRaises(ValueError):
            build_context(self.root / "media/bars.mp4", self.root, audio=True)
        with self.assertRaises(ValueError):
            build_context(self.root / "media/tone.wav", self.root)
        with self.assertRaises(ValueError):
            build_context(self.root / "media/bars.mp4", self.root, samples=0)

    def test_last_context_sample_uses_final_display_frame(self):
        actual = sample(self.root / "media/bars.mp4", 1.999, self.root / "last.jpg")
        self.assertAlmostEqual(actual, 2 - 1 / 24, delta=.001)

    def test_source_trims_reframe_and_cadence(self):
        self.cut["shots"] = [dict(self.shot, start=1.2, end=1.7),
                             dict(self.shot, start=.4, end=.9, x=1),
                             dict(self.shot, start=.1, end=.6)]
        frames = colors(render(self.cut, self.root, self.out))
        self.assertEqual(len(frames), 45)
        for i, rgb in enumerate(frames):
            self.assertGreater(rgb[[1, 2, 0][i // 15]], 200, f"Frame {i} was {rgb}")
        self.assertEqual(probe(self.out)["fps"], 30)
        self.assertLess(rms(samples(self.out), .2), 1)

    def test_review_seeks_only_intersecting_shots_and_cues(self):
        self.cut.update(width=1280, height=720)
        self.cut["shots"].insert(0, dict(self.shot, src="media/offline.mp4"))
        self.cut["cues"] = [dict(src="media/offline.wav", at=0, start=0, end=1)]
        render(self.cut, self.root, self.out, 2.8, 3.2, preview=True)
        info = probe(self.out)
        self.assertEqual((info["width"], info["height"]), (960, 540))
        frames = colors(self.out)
        self.assertEqual(len(frames), 12)
        self.assertGreater(frames[5][0], 200)
        self.assertGreater(frames[6][1], 200)

    def test_cue_position_level_and_fade_clock(self):
        self.cut["cues"] = [dict(src="media/tone.wav", at=.5, start=.7, end=1.7,
                                 volume=.5, fade=.3)]
        full = samples(render(self.cut, self.root, self.out))
        self.assertLess(rms(full, .3), 1)
        self.assertLess(rms(full, 1.6), 1)
        peak = rms(full, .95)
        self.assertGreater(peak, 500)
        self.assertAlmostEqual(rms(full, .625) / peak, .5, delta=.07)
        self.assertAlmostEqual(rms(full, 1.325) / peak, .5, delta=.07)
        review = samples(render(self.cut, self.root, self.out, .6, 1.4, preview=True))
        for t in (.625, .95, 1.325):
            self.assertAlmostEqual(rms(review, t - .6) / rms(full, t), 1, delta=.08)

    def test_mixed_audio_sources_and_shot_levels(self):
        audio = dict(self.shot, src="media/sound.mp4", start=.4, end=.9)
        self.cut["shots"] = [audio, dict(self.shot, end=.5), dict(audio, volume=.25)]
        data = samples(render(self.cut, self.root, self.out))
        self.assertGreater(rms(data, .2), 1000)
        self.assertLess(rms(data, .7), 1)
        self.assertAlmostEqual(rms(data, 1.2) / rms(data, .2), .25, delta=.04)

    def test_grades_and_fractional_boundaries(self):
        # If each shot's frame count were rounded individually, we'd get 15.
        self.cut["shots"] = [dict(self.shot, end=.115, look=look)
                             for look in ("mono", "cinema", "warm", "cool", "natural")]
        frames = colors(render(self.cut, self.root, self.out))
        self.assertEqual(len(frames), round(.115 * 5 * 30))
        self.assertLess(max(frames[0]) - min(frames[0]), 5)
        self.assertGreater(frames[-1][0], 200)

    def test_single_frame_inserts_are_not_dropped(self):
        self.cut["shots"] = [dict(self.shot, end=1 / 30, x=i % 2) for i in range(8)]
        frames = colors(render(self.cut, self.root, self.out))
        self.assertEqual([r > b for r, _, b in frames], [True, False] * 4)

    def test_invalid_ranges_and_missing_media_leave_export_intact(self):
        self.out.write_bytes(b"approved")
        with self.assertRaises(ValueError):
            render(self.cut, self.root, self.out, 2, 1)
        self.shot["src"] = "media/missing.mp4"
        with self.assertRaises(RuntimeError):
            render(self.cut, self.root, self.out)
        self.assertEqual(self.out.read_bytes(), b"approved")


if __name__ == "__main__":
    unittest.main()
