import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

from mor_helper import reports


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.where = Path(self.tmp.name) / "reports"

    def test_a_report_is_a_folder_of_its_state_its_log_and_its_sound(self):
        path = reports.write("music", {"a": 1}, ["one", "two"], np.zeros(48000, np.float32), where=self.where, now=0)
        self.assertEqual(path.parent, self.where)
        self.assertTrue(path.name.endswith(" music"))
        self.assertEqual(json.loads((path / "report.json").read_text("utf-8")), {"a": 1})
        self.assertEqual((path / "log.txt").read_text("utf-8"), "one\ntwo\n")
        self.assertGreater((path / "stream.wav").stat().st_size, 96000)

    def test_an_ad_blocker_report_has_no_sound_and_two_in_one_second_both_stay(self):
        first = reports.write("ads", {}, [], where=self.where, now=0)
        second = reports.write("ads", {}, [], where=self.where, now=0)
        self.assertNotEqual(first, second)
        self.assertFalse((first / "stream.wav").exists())
        self.assertTrue(first.exists() and second.exists())

    def test_text_cut_in_the_middle_of_a_character_is_written_escaped(self):
        # (JavaScript's slice can cut a character in two: JSON then carries half of it)
        path = reports.write("ads", {"page": "ab\ud83d"}, ["line \ud83d"], where=self.where, now=0)
        self.assertIn("\\ud83d", (path / "report.json").read_text("utf-8"))
        self.assertIn("\\ud83d", (path / "log.txt").read_text("utf-8"))

    def test_a_report_that_fails_halfway_leaves_no_folder_behind(self):
        with mock.patch("mor_helper.reports.songs.wav_bytes", side_effect=MemoryError()):
            with self.assertRaises(MemoryError):
                reports.write("music", {}, [], np.zeros(10, np.float32), where=self.where, now=0)
        self.assertEqual([p for p in self.where.iterdir()], [])

    def test_only_the_latest_reports_stay(self):
        made = []
        for i in range(5):
            made.append(reports.write("ads", {}, [], where=self.where, now=i, limit=3))
            os.utime(made[-1], (time.time() - 100 + i, time.time() - 100 + i))
        reports.write("ads", {}, [], where=self.where, now=99, limit=3)
        self.assertEqual(len([p for p in self.where.iterdir() if p.is_dir()]), 3)
        self.assertFalse(made[0].exists())

    def test_a_report_is_saved_even_when_an_old_one_vanishes_while_the_oldest_are_taken_away(self):
        for i in range(3):
            reports.write("ads", {}, [], where=self.where, now=i, limit=3)
        real = Path.stat
        gone = sorted(self.where.iterdir())[0]

        def stat(path, *args, **kwargs):  # (deleted in Explorer just then)
            if path == gone:
                raise FileNotFoundError(path)
            return real(path, *args, **kwargs)
        with mock.patch.object(Path, "stat", stat):
            path = reports.write("ads", {}, [], where=self.where, now=99, limit=3)
        self.assertTrue((path / "report.json").exists())

    def test_the_end_of_a_log_starts_at_a_whole_line(self):
        log = Path(self.tmp.name) / "helper.log"
        log.write_bytes("".join(f"line {i}\n" for i in range(1000)).encode())
        end = reports.tail(log, size=100)
        self.assertTrue(end.startswith("line "))
        self.assertTrue(end.endswith("line 999\n"))
        self.assertEqual(reports.tail(Path(self.tmp.name) / "none.log"), "")
