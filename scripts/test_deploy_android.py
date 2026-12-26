import runpy
import unittest
from pathlib import Path
from unittest.mock import patch

android_sdk = runpy.run_path(str(Path(__file__).with_name("deploy-android.py")))["android_sdk"]


class AndroidSdkTest(unittest.TestCase):
    def test_gradle_sdk_directory_is_used_when_environment_is_unset(self):
        with patch.object(Path, "is_file", return_value=True), patch.object(
            Path, "read_text", return_value="# SDK\nsdk.dir = /opt/Android\\ SDK\n"
        ):
            self.assertEqual(android_sdk({}), Path("/opt/Android SDK"))
            self.assertEqual(android_sdk({"ANDROID_HOME": "/custom"}), Path("/custom"))
            self.assertEqual(android_sdk({"ANDROID_SDK_ROOT": "/other"}), Path("/other"))


if __name__ == "__main__":
    unittest.main()
