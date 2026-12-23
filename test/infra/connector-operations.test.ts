import { expect, test } from "bun:test";
import { GOOGLE_OPERATIONS } from "../../src/infra/google/operations";
import { MICROSOFT_OPERATIONS } from "../../src/infra/microsoft/operations";
import { captureRequests, GOOGLE_SAMPLES, MICROSOFT_SAMPLES } from "./connector-operation-samples";
import pinned from "./fixtures/connector-requests.json";

// The fixture was captured from the operations as they were before their arguments were typed: the same arguments
// must keep building the same request, byte for byte. A deliberate change of a request rewrites it:
// bun -e 'import { captureRequests } from "./test/infra/connector-operation-samples"; await Bun.write("test/infra/fixtures/connector-requests.json", JSON.stringify(captureRequests(), null, 2) + "\n")'
test("every Google and Microsoft operation builds the request it was pinned to", () => {
  expect(Object.keys(GOOGLE_SAMPLES).sort()).toEqual(Object.keys(GOOGLE_OPERATIONS).sort());
  expect(Object.keys(MICROSOFT_SAMPLES).sort()).toEqual(Object.keys(MICROSOFT_OPERATIONS).sort());
  const captured = captureRequests();
  expect(Object.keys(captured)).toEqual(Object.keys(pinned));
  for (const [key, request] of Object.entries(captured)) expect({ key, ...request }).toEqual({ key, ...pinned[key as keyof typeof pinned] });
});
