"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { AskAdmin } from "@/components/studio/AskAdmin";
import { useUser } from "@/hooks/useUser";
import { Button, Card, ConfirmDialog, Input, Label, Skeleton } from "@/components/ui";
import { AlertCircleIcon, AlertTriangleIcon, CheckIcon, InfoIcon } from "@/components/ui/icons";
import { HelpHint } from "@/components/ui/HelpHint";
import { apiFetch } from "@/lib/ui/api-fetch";
import { errorFrom, jsonOf } from "@/lib/ui/api-answer";
import type { GitHubSettingsView } from "@/lib/github/settings";
import { refusalMessage } from "@/lib/roles/permissions";
import { timeAgo } from "@/lib/ui/time-ago";

/**
 * The GitHub tab on the Admin screen: the repository this organization keeps
 * its scripts in, and the access token the app uses for it. Out of the box
 * only the admin role has the GitHub registry permissions (lib/roles/permissions.ts),
 * and app/api/admin/github/route.ts checks them again on every request.
 *
 * The token never comes back to the browser, not even for an Admin: the route
 * only says whether one is saved and still readable.
 *
 * The repository and token are connected as a pair and then locked together:
 * while a pair is saved there is no form, only Remove. To use another
 * repository, remove the pair and connect the new repository with its token.
 *
 * GitHub is asked before anything is saved, so a token that can't open the
 * repository is turned down with the reason, under the box to fix.
 *
 * Every save and removal goes in the change log on the Roles & permissions tab.
 */

function isView(value: unknown): value is GitHubSettingsView {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const textOrNull = (field: unknown) => typeof field === "string" || field === null;
  return (
    (v.source === "organization" || v.source === "server" || v.source === "none") &&
    textOrNull(v.repository) &&
    typeof v.folder === "string" &&
    typeof v.tokenUnreadable === "boolean" &&
    textOrNull(v.updatedBy) &&
    textOrNull(v.updatedAt) &&
    typeof v.serverFallback === "boolean" &&
    textOrNull(v.cannotSave) &&
    typeof v.canUpdate === "boolean"
  );
}

type Problem = { field: "repository" | "token"; message: string };

export function GitHubTab({ active }: { active: boolean }) {
  const { roleLabel } = useUser();
  const repositoryId = useId();
  const tokenId = useId();

  const [view, setView] = useState<GitHubSettingsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Bumped after a save or a removal, to load the settings again.
  const [loads, setLoads] = useState(0);
  // Only drawn while nothing is saved, so it starts empty, and is emptied again after a save.
  const [repository, setRepository] = useState("");
  const [token, setToken] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [saving, setSaving] = useState<"save" | "remove" | null>(null);
  // What went wrong with the last save or removal, and which of the two it was.
  const [actionError, setActionError] = useState<{ what: "save" | "remove"; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  // Loaded each time the tab is opened, so a change made elsewhere shows.
  // Not while hidden: nobody is looking at it then.
  useEffect(() => {
    if (!active) return;
    let current = true;
    void (async () => {
      try {
        const response = await apiFetch("/api/admin/github", { cache: "no-store" });
        const body = await jsonOf(response);
        if (!current) return;
        if (!response.ok || !isView(body)) {
          setLoadError(errorFrom(body) ?? "Could not load the GitHub settings.");
          return;
        }
        setView(body);
        setLoadError(null);
      } catch {
        if (current) setLoadError("Network error while loading the GitHub settings.");
      }
    })();
    return () => {
      current = false;
    };
  }, [active, loads]);

  /** Clears what an earlier save said, before the next one. */
  function startAction(what: "save" | "remove") {
    setSaving(what);
    setActionError(null);
    setProblem(null);
    setNotice(null);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    startAction("save");
    const typedToken = token.trim();
    try {
      const response = await apiFetch("/api/admin/github", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        // Always the pair: a saved token is never reused for another repository.
        body: JSON.stringify({ repository, token: typedToken }),
      });
      const body = await jsonOf(response);
      if (!response.ok) {
        const reason = errorFrom(body) ?? "Could not save the GitHub settings.";
        const field = (body as { field?: unknown } | null)?.field;
        if (field === "repository" || field === "token") setProblem({ field, message: reason });
        else setActionError({ what: "save", message: reason });
        return;
      }
      const saved = body as { created?: unknown; repository?: unknown };
      const label = typeof saved.repository === "string" ? saved.repository : repository.trim();
      setNotice(
        saved.created === true
          ? `Saved. ${label} did not exist, so the app made it on GitHub as a private repository.`
          : `Saved. GitHub accepted the token for ${label}.`
      );
      setRepository("");
      setToken("");
      setLoads((n) => n + 1);
    } catch {
      setActionError({ what: "save", message: "Network error while saving. Nothing was changed." });
    } finally {
      setSaving(null);
    }
  }

  async function remove() {
    if (saving) return;
    startAction("remove");
    try {
      const response = await apiFetch("/api/admin/github", { method: "DELETE" });
      if (!response.ok) {
        setActionError({
          what: "remove",
          message: errorFrom(await jsonOf(response)) ?? "Could not remove the GitHub settings.",
        });
        return;
      }
      setNotice("Removed. The scripts already in the repository are still there.");
      setToken("");
      setLoads((n) => n + 1);
    } catch {
      setActionError({ what: "remove", message: "Network error while removing. Nothing was changed." });
    } finally {
      setSaving(null);
    }
  }

  if (loadError && !view) {
    return (
      <div className="adm-note" role="alert">
        <AlertCircleIcon size={15} className="ico" />
        <div>
          <div className="title">{"Couldn't load the GitHub settings"}</div>
          <div className="body">{loadError}</div>
        </div>
      </div>
    );
  }

  if (!view) {
    return (
      <div className="space-y-3" aria-busy="true">
        <Skeleton width="100%" height={96} radius={14} />
        <Skeleton width="100%" height={160} radius={14} />
      </div>
    );
  }

  const editable = view.canUpdate && view.cannotSave === null;
  const ownSettings = view.source === "organization";
  // A saved pair is locked: it can be removed, never changed.
  const canConnect = editable && !ownSettings;
  const repositoryProblem = problem?.field === "repository" ? problem.message : null;
  const tokenProblem = problem?.field === "token" ? problem.message : null;

  return (
    <div className="space-y-6">
      {actionError && (
        <div className="adm-note" role="alert">
          <AlertCircleIcon size={15} className="ico" />
          <div>
            <div className="title">{actionError.what === "remove" ? "Couldn't remove" : "Couldn't save"}</div>
            <div className="body">{actionError.message}</div>
          </div>
        </div>
      )}
      {notice && (
        <div className="adm-note" role="status">
          <CheckIcon size={15} className="ico" />
          <div className="body">{notice}</div>
        </div>
      )}

      <Card className="p-4 sm:p-5">
        <h3 className="adm-h">Where scripts are kept</h3>
        <div className="mt-2 text-[13.5px]">
          {ownSettings ? (
            <>
              <p>
                {"Scripts are kept in the GitHub repository "}
                <span className="mono font-medium">{view.repository}</span>
                {view.folder ? `, in its ${view.folder} folder.` : "."}
              </p>
              {!view.tokenUnreadable && (
                <p className="mt-1">{"Its access token is saved, encrypted, and never shown."}</p>
              )}
              {view.updatedBy && view.updatedAt && (
                <p className="text-[12.5px] mt-1" style={{ color: "var(--text-3)" }}>
                  {`Saved by ${view.updatedBy}, ${timeAgo(view.updatedAt)}.`}
                </p>
              )}
              <p className="text-[12.5px] mt-2" style={{ color: "var(--text-3)" }}>
                {"The repository and token are locked together, so neither can be changed. " +
                  "To use another repository, remove these settings and connect it with its own token."}
              </p>
            </>
          ) : view.source === "server" ? (
            <p>
              This organization uses the GitHub settings the app was set up with. They are not shown here.
              {editable && " Connecting a repository and token below replaces them for this organization."}
            </p>
          ) : (
            <p>{"Not connected. Scripts can't be pushed to GitHub or pulled from it yet."}</p>
          )}
        </div>

        {view.tokenUnreadable && (
          <div className="adm-note adm-note--warn mt-3">
            <AlertTriangleIcon size={15} className="ico" />
            <div>
              <div className="title">{"The saved token can't be read"}</div>
              <div className="body">
                {"The server's encryption key has changed since the token was saved, so the app can't use it. " +
                  "Remove these settings, then connect the repository again with its token."}
              </div>
            </div>
          </div>
        )}

        {view.cannotSave !== null ? (
          <div className="adm-note mt-3">
            <InfoIcon size={15} className="ico" />
            <div>
              <div className="title">{"These settings can't be changed here"}</div>
              <div className="body">{view.cannotSave}</div>
            </div>
          </div>
        ) : (
          !view.canUpdate && (
            <div className="adm-note mt-3">
              <InfoIcon size={15} className="ico" />
              <div>
                <div className="title">You can see these settings but not change them</div>
                <div className="body">
                  {refusalMessage(roleLabel, "github:update")}
                  <AskAdmin permission="github:update" />
                </div>
              </div>
            </div>
          )
        )}

        {editable && ownSettings && (
          <div className="mt-4">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving !== null}
              onClick={() => setConfirmRemove(true)}
            >
              {saving === "remove" ? "Removing..." : "Remove"}
            </Button>
          </div>
        )}
      </Card>

      {canConnect && (
        <Card className="p-4 sm:p-5">
          <form onSubmit={(event) => void save(event)} noValidate>
            <h3 className="adm-h">Connect a repository</h3>
            <div className="mt-2 space-y-3">
              <div>
                <div className="flex items-center mb-1">
                  <Label htmlFor={repositoryId}>Repository</Label>
                  <HelpHint label="Repository">
                    Type it as owner/name, or paste its address from GitHub. If it does not exist yet, the app
                    makes it as a private repository with the token below.
                  </HelpHint>
                </div>
                <Input
                  id={repositoryId}
                  mono
                  value={repository}
                  placeholder="acme/schema-scripts"
                  autoComplete="off"
                  spellCheck={false}
                  readOnly={saving !== null}
                  onChange={(event) => {
                    setRepository(event.target.value);
                    if (problem?.field === "repository") setProblem(null);
                  }}
                  aria-invalid={repositoryProblem ? true : undefined}
                  aria-describedby={repositoryProblem ? `${repositoryId}-problem` : undefined}
                />
                {repositoryProblem && (
                  <p id={`${repositoryId}-problem`} className="field-problem mt-1.5">
                    {repositoryProblem}
                  </p>
                )}
              </div>
              <div>
                <div className="flex items-center mb-1">
                  <Label htmlFor={tokenId}>Access token</Label>
                  <HelpHint label="Access token">
                    A GitHub fine-grained token that may read and write this repository (Contents: Read and
                    write). For the app to make a missing repository, the token also needs Administration: Read and
                    write on all repositories. It is stored encrypted and never shown again. Help has the steps.
                  </HelpHint>
                </div>
                <Input
                  id={tokenId}
                  type="password"
                  mono
                  value={token}
                  placeholder="github_pat_..."
                  autoComplete="off"
                  spellCheck={false}
                  readOnly={saving !== null}
                  onChange={(event) => {
                    setToken(event.target.value);
                    if (problem?.field === "token") setProblem(null);
                  }}
                  aria-invalid={tokenProblem ? true : undefined}
                  aria-describedby={tokenProblem ? `${tokenId}-problem` : undefined}
                />
                {tokenProblem && (
                  <p id={`${tokenId}-problem`} className="field-problem mt-1.5">
                    {tokenProblem}
                  </p>
                )}
              </div>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={saving !== null}>
                {saving === "save" ? "Checking with GitHub..." : "Save"}
              </Button>
            </div>
          </form>
        </Card>
      )}

      <ConfirmDialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        onConfirm={() => void remove()}
        title="Remove the GitHub settings?"
        description={
          view.serverFallback
            ? "The app forgets this repository and its token, and this organization goes back to the GitHub settings the app was set up with. Scripts already in the repository stay there. The removal goes in the change log."
            : "The app forgets this repository and its token, so scripts can't be pushed or pulled until a repository is connected again with its token. Scripts already in the repository stay there. The removal goes in the change log."
        }
        confirmLabel="Remove"
        destructive
      />
    </div>
  );
}
