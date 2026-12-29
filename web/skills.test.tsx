import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BuiltinSkillsDialog, SkillPreview, SkillsPage, frontmatterOf, viewedByKey } from "./components/skills";
import { Dialog } from "./components/dialog";
import { trapKey } from "./components/focus-trap";
import { routeOf } from "./router";

test("Skills belongs to the workspace navigation; a new skill is a button in the page's head", () => {
  expect(routeOf("/workspaces/work/skills")).toEqual({ page: "workspace", name: "work", tab: "skills" });
  const html = renderToStaticMarkup(<SkillsPage house="work" notify={() => {}} />);
  expect(html).toContain("Shared by every bot in work");
  expect(html).toContain('<button class="btn primary">+ New skill</button>');
  expect(html).toContain("Loading skills…"); // before the list comes
});

test("a skill's frontmatter: its fields (quotes off), and the body after it", () => {
  const { fields, body } = frontmatterOf('---\nname: review\ndescription: "Check a diff: bugs first"\n---\n\n# Review\n');
  expect(fields).toEqual({ name: "review", description: "Check a diff: bugs first" });
  expect(body).toBe("\n# Review\n");
  expect(frontmatterOf("# No frontmatter\n")).toEqual({ fields: {}, body: "# No frontmatter\n" });
});

test("Markdown preview: the frontmatter as its header, formatting without active HTML, remote images or script links", () => {
  const head = renderToStaticMarkup(<SkillPreview content={"---\nname: review\ndescription: Check a diff\n---\n# Title"} />);
  expect(head).toContain('<header class="skill-preview-head"><span class="skill-preview-name">review</span><p>Check a diff</p></header>');
  expect(head).not.toContain("name: review"); // not as text
  const html = renderToStaticMarkup(<SkillPreview content={'# Title\n\n**bold**\n\n<script>alert(1)</script>\n\n![pixel](https://evil.test/track)\n\n[click](javascript:alert(1))'} />);
  expect(html).toContain("<h1>Title</h1>");
  expect(html).toContain("<strong>bold</strong>");
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("https://evil.test");
});

const BUILTIN = [
  { name: "household-network", description: "Reach a blocked host.", content: "---\nname: household-network\ndescription: Reach a blocked host.\n---\n\n# Network\n" },
  { name: "household-memory", description: "Remember things.", content: "---\nname: household-memory\n---\n", plugin: { id: "memory", label: "Memory" } },
];
const OWN = [{ path: "review", kind: "directory" as const, size: 0 }, { path: "review/SKILL.md", kind: "file" as const, size: 10 }];
const page = (entries: typeof OWN, builtin = BUILTIN, builtinOpen = false) => renderToStaticMarkup(<SkillsPage house="work" notify={() => {}} initial={{ entries, builtin, builtinOpen }} />);
/** Anything of the built-in skills shown on the page itself (not in a dialog). */
const inline = (html: string) => html.split('role="dialog"')[0]!.match(/household-network|household-memory|Remember things|Reach a blocked host|>Built-in</);

test("no skills of its own: a clean empty state, its New skill and a link to the built-in ones, none of them listed on the page", () => {
  const html = page([]);
  expect(html).toMatch(/<div class="skills-blank">.*<span class="strong">No skills in work yet<\/span>.*<button class="btn primary">\+ New skill<\/button><button type="button" class="text-btn plain text-link" aria-haspopup="dialog">Built-in skills \(2\)<\/button><\/div>/);
  expect(inline(html)).toBeNull();
  expect(html).not.toContain('role="dialog"');
  expect(html).not.toContain('class="btn" aria-haspopup="dialog"'); // not in the page's head too
  expect(html.match(/\+ New skill/g)?.length).toBe(1); // the empty state's, not the head's too
});

test("skills of its own: the same Built-in skills (N) button in the page's head, nothing built-in in the list", () => {
  const html = page(OWN);
  expect(html).toMatch(/<div class="page-head">.*<button type="button" class="btn" aria-haspopup="dialog">Built-in skills \(2\)<\/button><button class="btn primary">\+ New skill<\/button>.*<\/div>/);
  expect(html).toContain('<span class="skill-name">review</span>'); // its own, as before
  expect(inline(html)).toBeNull();
  expect(html).not.toContain("skills-blank");
  expect(html.match(/\+ New skill/g)?.length).toBe(1); // the head's
  // None built in: no button in either state.
  for (const entries of [[], OWN]) expect(page(entries, [])).not.toContain("Built-in skills");
  // A bot's tab and a capability's have their own hint, no dialog.
  expect(renderToStaticMarkup(<SkillsPage house="work" pet="owl" notify={() => {}} initial={{ entries: [], builtin: BUILTIN }} />)).not.toContain("aria-haspopup");
});

test("the built-in skills' dialog opens over either state: each skill's name, plugin, what it is for, a View each; nothing edits them", () => {
  for (const entries of [[], OWN]) {
    const html = page(entries, BUILTIN, true);
    const dialog = html.slice(html.indexOf('<div class="scrim"'));
    expect(dialog).toContain('role="dialog" aria-modal="true" aria-label="Built-in skills (2)"');
    expect(dialog).toContain("household-network");
    expect(dialog).toContain("Reach a blocked host.");
    expect(dialog).toContain("Plugin Memory. Remember things.");
    expect(dialog).toContain("They change with Household&#x27;s updates.");
    expect(dialog.match(/aria-expanded="false">View<\/button>/g)?.length).toBe(2);
    for (const { name } of BUILTIN) expect(dialog).toContain(`aria-label="View ${name}"`); // which View, read out
    // Opened from the keyboard (a click with no clicks counted), the focus goes to the text; by a pointer it is only scrolled to.
    expect(viewedByKey(0)).toBe(true);
    expect(viewedByKey(1)).toBe(false);
    expect(dialog).not.toContain("Save");
    expect(inline(html)).toBeNull(); // still none on the page under it
  }
});

// No DOM in these tests (static markup only): the ways out are checked as markup and as the handlers they call.
test("the built-in skills' dialog: × and one Close (no Cancel), its onClose the page's, Escape in its trap closes", () => {
  const html = renderToStaticMarkup(<BuiltinSkillsDialog skills={BUILTIN} onClose={() => {}} />);
  expect(html).toContain('<h2 class="dialog-title">Built-in skills (2)</h2><button type="button" class="icon-btn dialog-close" aria-label="Close">');
  expect(html).toContain('<button type="submit" class="btn primary">Close</button>');
  expect(html).not.toContain(">Cancel<");
  // Its onClose is the page's: × , Close, Escape and the scrim all end there (the focus goes back to the button that opened it).
  const closes: string[] = [];
  const element = BuiltinSkillsDialog({ skills: BUILTIN, onClose: () => closes.push("closed") });
  expect(element.type).toBe(Dialog);
  expect(element.props.spec.readOnly).toBe(true);
  element.props.onClose();
  expect(closes).toEqual(["closed"]);
  // Escape in a dialog's trap closes it.
  let prevented = false;
  trapKey({ key: "Escape", shiftKey: false, preventDefault: () => { prevented = true; } }, {} as HTMLElement, null, () => closes.push("escape"));
  expect(closes).toEqual(["closed", "escape"]);
  expect(prevented).toBe(true);
  // A dialog that asks for something keeps Cancel and has no ×.
  const asking = renderToStaticMarkup(<Dialog spec={{ title: "Delete?", confirmLabel: "Delete", onConfirm: async () => {} }} onClose={() => {}} />);
  expect(asking).toContain(">Cancel<");
  expect(asking).not.toContain("dialog-close");
});
