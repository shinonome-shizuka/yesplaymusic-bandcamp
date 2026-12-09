import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bandcamp"))
from download_flac import DownloadExpired, parse_status, ready_url


class StatusTests(unittest.TestCase):
    def test_current_json(self):
        self.assertEqual(parse_status(b'{"result":"ok"}')["result"], "ok")

    def test_expired_callback(self):
        class Opener:
            def open(self, request, timeout):
                return io.BytesIO(b'if ( window.Downloads ) { Downloads.statResult( '
                                  b'{"result":"err","errortype":"ExpirationError"} ) };')
        with self.assertRaises(DownloadExpired):
            ready_url(Opener(), "https://popplers5.bandcamp.com/download/album?enc=flac")

    def test_receipt_html(self):
        with self.assertRaises(ValueError):
            parse_status(b"<html><title>Download</title></html>")
