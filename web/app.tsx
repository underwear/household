import { ScoutDetailPage } from "./components/scouts";
import { ScoutDraftPage } from "./components/scout-drafts";
import { CapabilityPage } from "./components/capabilities";
import { TimezoneSettings } from "./components/timezone-settings";
import { LoginServiceSection } from "./components/login-service";
import { PluginPage, PluginsSection } from "./components/plugins";
import { BackupPage } from "./components/backup";
import { ApprovalsPage, useApprovalsWaiting } from "./components/approvals";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, SignedOut, whenSignedOut, type WorkspaceView, type KeyView, type MeView } from "./api";
import { useDialog } from "./components/dialog";
import { WorkspacePage } from "./components/workspace";
import { WorkspacesPage, NewWorkspaceDialog } from "./components/workspaces";
import { SetupPage } from "./components/setup";
import { KeysSection } from "./components/keys";
import { Cluster, Page } from "./components/layout";
import { Link } from "./components/link";
import { BotDetailPage } from "./components/bot-detail";
import { Shell } from "./components/shell";
import { SignIn } from "./components/sign-in";
import { Toast, type ToastSpec } from "./components/toast";
import { approvalsFilter, workspacePath, navigate, redirect, routeOf, usePlace } from "./router";
import { budgetSync, withBudgets, type StampedBudget } from "./components/workspace-resources";
import { savedTheme, saveTheme } from "./theme";

/** Signed in: the shell and the page of the route; otherwise the sign-in screen. Data is refetched after writes. */
export function App() {
  // The query too: a page that reads it (Approvals' filter) follows a link that changes only it, and Back and Forward.
  const { path, search } = usePlace();
  const route = routeOf(path);
  // A path that stands for another (a workspace's own: its first page) is replaced by it.
  useEffect(() => {
    const shown = routeOf(path);
    if (shown.page === "redirect") redirect(shown.to + location.search + location.hash);
  }, [path]);
  /** undefined: not known yet; null: signed out. */
  const [me, setMe] = useState<MeView | null>();
  const [fetched, setWorkspaces] = useState<WorkspaceView[]>();
  /**
   * Each workspace's one budget, from the workspaces' fetch and Resources' poll (every 5 s), the newest by when its
   * request started: shown everywhere (the Resources page, the sidebar's over-capacity dot).
   */
  const [budgets, setBudgets] = useState<ReadonlyMap<string, StampedBudget>>(() => new Map());
  const [budgetsSync] = useState(() => budgetSync((house) => api.resources(house), setBudgets));
  const houses = useMemo(() => fetched && withBudgets(fetched, budgets), [fetched, budgets]);
  const [keys, setKeys] = useState<KeyView[]>([]);
  const [problem, setProblem] = useState<string>();
  const [toast, setToast] = useState<ToastSpec>();
  const notify = useCallback((text: string, warning = false) => setToast({ text, warning }), []);
  const [theme, setTheme] = useState(savedTheme);
  const [creating, setCreating] = useState(false);
  const dialog = useDialog();
  const approvalsWaiting = useApprovalsWaiting(me !== null && me !== undefined);

  const refresh = useCallback(async () => {
    try {
      const started = budgetsSync.start();
      const [foundWorkspaces, foundKeys] = await Promise.all([api.houses(), api.keys()]);
      setWorkspaces(foundWorkspaces);
      budgetsSync.fetched(foundWorkspaces, started); // its budgets, unless a poll started after it has answered
      setKeys(foundKeys);
      setProblem(undefined);
    } catch (error) {
      if (!(error instanceof SignedOut)) setProblem((error as Error).message);
    }
  }, [budgetsSync]);

  useEffect(() => {
    whenSignedOut(() => setMe(null));
    api
      .me()
      .then((found) => {
        setMe(found);
        return refresh();
      })
      .catch((error) => error instanceof SignedOut || setProblem((error as Error).message));
    // Back to the tab: the config may have changed from the CLI meanwhile.
    const focused = () => void refresh();
    addEventListener("focus", focused);
    return () => removeEventListener("focus", focused);
  }, [refresh]);

  const hideToast = useCallback(() => setToast(undefined), []);

  // Nothing set up yet: the guided setup instead of an empty list.
  useEffect(() => {
    if (route.page !== "workspaces" || houses?.length !== 0 || sessionStorage.getItem("household.setup-offered")) return;
    sessionStorage.setItem("household.setup-offered", "1"); // once: «Workspaces» from the setup stays there
    redirect("/setup");
  }, [route.page, houses?.length]);

  if (route.page === "redirect") return null; // replaced at once (the effect above): nothing for that frame
  if (me === null) return <SignIn host={location.host} failed={new URLSearchParams(location.search).has("signin")} />;
  if (me === undefined || houses === undefined) return problem ? (
      <Page title="Household">
        <p className="error">{problem}</p>
      </Page>
    ) : null;

  const houseName = route.page === "workspace" ? route.name : (route.page === "bot" || route.page === "scout" || route.page === "capability" || route.page === "scout-draft") ? route.workspace : undefined;
  const house = houses.find((candidate) => candidate.name === houseName);
  const pet = route.page === "bot" ? house?.pets.find((candidate) => candidate.name === route.bot) : undefined;
  const capacity = { host: me.host, houses };
  const signOut = () =>
    dialog.open({
      title: "Sign out?",
      body: "Run house dashboard in your terminal to sign in again.",
      confirmLabel: "Sign out",
      onConfirm: async () => {
        await api.signOut();
        navigate("/");
        setMe(null);
      },
    });

  return (
    <>
      <Shell
        me={me}
        houses={houses}
        house={house?.name}
        pet={pet?.name}
        tab={route.page === "workspace" ? route.tab : undefined}
        path={path}
        problem={problem}
        theme={theme}
        onToggleTheme={() => {
          const next = theme === "dark" ? "light" : "dark";
          saveTheme(next);
          setTheme(next);
        }}
        onSignOut={signOut}
        onNewWorkspace={() => setCreating(true)}
        approvalsWaiting={approvalsWaiting}
      >
        {route.page === "workspaces" && <WorkspacesPage houses={houses} platforms={me.platforms} onNewWorkspace={() => setCreating(true)} />}
        {route.page === "approvals" && <ApprovalsPage key={search} houses={houses} workspace={approvalsFilter(search)} notify={notify} />}
        {route.page === "setup" && (
          <SetupPage key={path + search} houses={houses} keys={keys} agents={me.agents} setup={me.setup} host={me.host} refresh={refresh} />
        )}
        {route.page === "settings" && (
          <Page title="Settings">
            <TimezoneSettings />
            <LoginServiceSection />
            <KeysSection keys={keys} houses={houses.map((each) => each.name)} providers={me.providers} setup={me.setup} noteMax={me.noteMax} refresh={refresh} notify={notify} />
            <PluginsSection notify={notify} />
          </Page>
        )}
        {route.page === "plugin" && <PluginPage key={route.id} id={route.id} notify={notify} />}
        {route.page === "backup" && <BackupPage notify={notify} />}
        {route.page === "workspace" && house && <WorkspacePage key={house.name} house={house} tab={route.tab} bot={route.bot} known={me} keys={keys} capacity={capacity} refresh={refresh} notify={notify} pollBudget={budgetsSync.poll} />}
        {route.page === "capability" && house && <CapabilityPage key={`${house.name}/${route.capability}`} house={house} name={route.capability} reservedEnv={me.reservedEnv} refresh={refresh} notify={notify} />}
        {route.page === "scout-draft" && house && <ScoutDraftPage key={`${house.name}/${route.draft}`} house={house} id={route.draft} refresh={refresh} notify={notify} />}
        {route.page === "scout" && house && <ScoutDetailPage key={`${house.name}/${route.scout}`} house={house} name={route.scout} tab={route.tab} agents={me.agents} keys={keys} refresh={refresh} notify={notify} />}
        {route.page === "bot" && house && pet && <BotDetailPage key={`${house.name}/${pet.name}`} house={house} pet={pet} tab={route.tab} agents={me.agents} platforms={me.platforms} kinds={me.channelKinds} keys={keys} capacity={capacity} refresh={refresh} notify={notify} />}
        {route.page === "bot" && house && !pet && <Page title={`No bot named ${route.bot}`}><Link className="text-link" href={workspacePath(house.name, "bots")}>All bots in {house.name}</Link></Page>}
        {route.page === "missing" && (
          <Page title="No such page">
            <Cluster>
              <Link href="/" className="btn">
                All workspaces
              </Link>
            </Cluster>
          </Page>
        )}
        {(route.page === "workspace" || route.page === "bot" || route.page === "scout" || route.page === "capability" || route.page === "scout-draft") && !house && (
          <Page title={`No workspace named ${houseName}`}>
            <Cluster>
              <Link href="/" className="btn">
                All workspaces
              </Link>
            </Cluster>
          </Page>
        )}
      </Shell>
      {creating && (
        <NewWorkspaceDialog
          onClose={() => setCreating(false)}
          onCreated={async (name, warning) => {
            await refresh();
            navigate(workspacePath(name));
            notify(warning ?? `Workspace ${name} created`, warning !== undefined);
          }}
        />
      )}
      {dialog.element}
      {toast && <Toast spec={toast} onDone={hideToast} />}
    </>
  );
}
