// Compiled by test/scripts/release-build.test.ts as the release compiles house: a scout lock imported as JSON, as
// src/app/scout-images.ts imports src/app/release-scout-images.json, must be in the binary (scripts/build-release.ts
// checks its digests are) and read back whole.
import { formatScoutImageLock, parseScoutImageLock } from "../../../src/core/scout-image-lock";
import lock from "./release-scout-images.json" with { type: "json" };

process.stdout.write(formatScoutImageLock(parseScoutImageLock(lock)));
