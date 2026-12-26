"""Studio tests run offline with a disposable local project and no account."""
import http.client
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

if __package__:
    from . import app, director
else:
    import app
    import director


class StudioTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.src = "media/test.mp4"
        self.assets = [dict(src=self.src, width=320, height=180, duration=6, audio=True)]
        self.shot = dict(src=self.src, start=1, end=5, zoom=1, x=.5, y=.5, look="cool", volume=.8)
        self.cut = dict(director.DEFAULT, shots=[self.shot], cues=[])
        state = director.read(self.root)
        state["assets"] = self.assets
        director.save(self.root, state)

    def test_reversible_timeline(self):
        def edit(action, rev):
            return director.change(self.root, action, dict(revision=rev, cut=self.cut))
        self.assertEqual(edit("save", 1)["cut"], self.cut)
        with self.assertRaisesRegex(ValueError, "changed"):
            edit("save", 1)
        self.assertEqual(edit("undo", 2)["cut"]["shots"], [])
        self.assertEqual(edit("redo", 3)["cut"], self.cut)
        edit("undo", 4)
        self.shot["start"] = 2
        self.assertEqual(edit("save", 5)["redo"], 0)

    def test_validation(self):
        for data in [dict(src="../private.mp4"), dict(start=-1), dict(end=7),
                     dict(zoom=0), dict(x=float("nan")), dict(look="unknown"), dict(script="run"),
                     dict(end=1.001), dict(volume=1.1)]:
            with self.subTest(data=data), self.assertRaises(ValueError):
                director.validate(dict(self.cut, shots=[{**self.shot, **data}]), self.assets)
        cue = dict(src=self.src, start=0, end=2, at=1, volume=1, fade=.5)
        self.cut["cues"].append(cue)
        director.validate(self.cut, self.assets)
        for patch_data in [dict(fade=1.5), dict(at=4), dict(start=2), dict(volume=-1)]:
            with self.assertRaises(ValueError):
                director.validate(dict(self.cut, cues=[{**cue, **patch_data}]), self.assets)

    def test_proposal_cannot_save_or_read_arbitrary_files(self):
        payload = dict(prompt="Cooler shadows", selected=0, time=1, revision=1)
        original = director.read(self.root)

        def fake_run(args, **kwargs):
            self.assertIn("read-only", args)
            self.assertIn("--ephemeral", args)
            result = Path(args[args.index("-o")+1])
            result.write_text(json.dumps(dict(note="Change", cut=self.cut)), encoding="utf-8")
            return app.subprocess.CompletedProcess(args, 0)

        with patch.object(director.shutil, "which", return_value="codex"), patch.object(
                director.subprocess, "run", side_effect=fake_run):
            self.assertEqual(director.propose(self.root, payload)["cut"], self.cut)
            self.shot["src"] = "media/not-imported.mp4"
            with self.assertRaises(ValueError):
                director.propose(self.root, payload)
        self.assertEqual(original, director.read(self.root))

    def test_local_server(self):
        with patch.object(app, "PROJECTS", self.root):
            project = app.project("sample")
            (project / "media/test.mp4").write_bytes(b"abcdefghij")
            with app.ThreadingHTTPServer(("127.0.0.1", 0), app.Handler) as server:
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                client = http.client.HTTPConnection(*server.server_address, timeout=5)

                def request(path, headers=None, method="GET"):
                    client.request(method, path, headers=headers or {})
                    res = client.getresponse()
                    return res.status, res.read()

                try:
                    file = "/media/test.mp4?p=sample"
                    self.assertEqual(request(file, {"Range": "bytes=2-5"}), (206, b"cdef"))
                    self.assertEqual(request(file, {"Range": "bytes=-3"}), (206, b"hij"))
                    self.assertEqual(request(file, {"Range": "bytes=14-18"})[0], 416)
                    self.assertEqual(request("/state", {"Host": "other.example"})[0], 403)
                    self.assertEqual(request("/state", {"Origin": "https://other.example"})[0], 403)
                    self.assertEqual(request("/state?p=../escape")[0], 400)
                    self.assertEqual(request("/save", method="POST")[0], 400)
                    self.assertEqual(request("/project.json?p=sample")[0], 404)
                finally:
                    client.close()
                    server.shutdown()
                    thread.join()


if __name__ == "__main__":
    unittest.main()
