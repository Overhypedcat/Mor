"""tools/amo_listing.py: the store gets each paragraph, heading and list item on one line. Run from the repo root:
helper\.venv\Scripts\python -m unittest tools.test_amo_listing"""
import unittest

from tools import amo_listing


class UnwrapTests(unittest.TestCase):
    def test_lines_wrapped_for_an_editor_become_one_per_paragraph_heading_and_item(self):
        text = ("First line of a paragraph\ngoes on here.\n\n**A heading**\nIts paragraph\ncontinues.\n\n"
                "- an item\n  that wraps\n- another\n\n**Privacy:** inline\nheading text.")
        self.assertEqual(amo_listing.unwrap(text),
                         "First line of a paragraph goes on here.\n\n**A heading**\nIts paragraph continues.\n\n"
                         "- an item that wraps\n- another\n\n**Privacy:** inline heading text.")

    def test_the_real_description_has_no_line_ending_mid_sentence(self):
        description = amo_listing.texts()["description"][amo_listing.LOCALE]
        for line in description.split("\n"):
            if line and not line.startswith("**") or line.startswith("**Privacy"):
                self.assertRegex(line, r"[.:)]$|github\.com/\S+$", line)


if __name__ == "__main__":
    unittest.main()
