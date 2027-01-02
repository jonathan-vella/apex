// Windows resolves bare executable names (git, az, python) from the current
// directory before PATH, so an untrusted repository could plant one.
process.env.NoDefaultCurrentDirectoryInExePath = "1";
