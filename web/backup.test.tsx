import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BackupPage } from "./components/backup";
import { petState } from "./components/bot-state";
import { routeOf } from "./router";

test("Household · Backup: how a backup is made, and the parked data (loading first)", () => {
  const html = renderToStaticMarkup(<BackupPage notify={() => {}} />);
  expect(html).toContain("<code>house export</code>");
  expect(html).toContain("Parked data");
  expect(routeOf("/backup")).toEqual({ page: "backup" });
});

test("a bot paused while a backup copies its files says so", () => {
  expect(petState("paused")).toEqual({ tone: "busy", label: "Paused for backup" });
});
