// Compiled by test/scripts/release-build.test.ts as the release compiles house: a lock imported as JSON, as
// src/app/agent-images.ts imports src/app/release-images.json, must be in the binary (scripts/build-release.ts checks
// its digests are) and read back whole.
import { formatImageLock, parseImageLock } from "../../../src/core/image-lock";
import lock from "./release-images.json" with { type: "json" };

process.stdout.write(formatImageLock(parseImageLock(lock)));
