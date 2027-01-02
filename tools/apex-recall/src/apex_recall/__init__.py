"""apex-recall: Progressive session recall CLI for APEX agent-output artifacts."""

import os

__version__ = "0.2.0"

# Windows: never resolve executables (git, az) from the current directory.
os.environ["NoDefaultCurrentDirectoryInExePath"] = "1"
