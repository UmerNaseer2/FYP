import { LockIcon } from "@/components/ui/icons";

/**
 * The small line under a "View on GitHub" link. GitHub hides a private
 * repository from anyone not signed in with access and shows its Page not
 * found instead, which reads as a failed push when the push worked.
 */
export function PrivateRepoHint() {
  return (
    <div className="repo-hint">
      <LockIcon size={14} aria-hidden="true" />
      <span>
        Private repository? GitHub shows Page not found unless you are signed in to GitHub with an
        account that can open it.
      </span>
    </div>
  );
}
