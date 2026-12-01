// Which versions of a run are retired in the GitHub registry.
//
// Deploy hides a retired version, and Version Sync marks it. Both are screens,
// and a screen is a courtesy: a request posted straight to the apply route
// could still name a retired version. So the apply route asks here before it
// runs anything, and refuses the run when the answer names one.
//
// Rolling a version back never asks. A database that already ran a retired
// version keeps it and may still undo it.

import { githubConfigFor } from "@/lib/github-config";
import { familyPathProblem, isRetiredVersion, retiredNoteVersions } from "@/lib/registry-push";
import { listFamilyFiles } from "@/lib/github-registry";
import { registryRoot, reservedFolderProblem, type RegistryOwner } from "@/lib/registry-paths";

export type RunVersion = { scriptName: string; version: string };

/** Said by the apply route when a run names a retired version. */
export function retiredRunMessage(retired: ReadonlyArray<RunVersion>): string {
  const names = retired.map(({ scriptName, version }) => `v${version} of "${scriptName}"`);
  const list = names.length <= 3 ? names.join(", ") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
  const subject = retired.length === 1 ? `${list} is retired` : `These versions are retired: ${list}`;
  return (
    `${subject}. A retired version can't be run on a database, so nothing was run. ` +
    `A database that already ran it can still roll it back. To bring a retired version back, ` +
    `delete its retired note in GitHub.`
  );
}

/**
 * The versions of this run that have a retired note in the registry.
 *
 * Reads a version the same way the pull route does (isRetiredVersion), so the
 * route refuses exactly what Deploy hides.
 *
 * Never throws, and answers an empty list when it cannot tell: GitHub is not
 * set up for the organization, the folder could not be listed, or the names
 * are not ones the registry could hold. A run that has nothing to do with the
 * registry must not stop because GitHub is down. One listing per family.
 */
export async function retiredVersionsInRun(input: {
  owner: RegistryOwner;
  database: string;
  schema: string;
  versions: ReadonlyArray<RunVersion>;
}): Promise<RunVersion[]> {
  try {
    if (input.versions.length === 0) return [];
    const config = await githubConfigFor(input.owner);
    if (!config.ok) return [];

    const { database, schema } = input;
    const root = registryRoot(input.owner);
    if (reservedFolderProblem(root, database, schema)) return [];

    const retiredByFamily = new Map<string, string[]>();
    const found: RunVersion[] = [];
    for (const { scriptName, version } of input.versions) {
      if (!retiredByFamily.has(scriptName)) {
        let retired: string[] = [];
        if (!familyPathProblem(database, schema, scriptName)) {
          const listing = await listFamilyFiles(config, root, database, schema, scriptName);
          if (listing.ok) {
            retired = retiredNoteVersions(listing.files);
          } else {
            console.error(`Apply: could not check "${scriptName}" for retired versions: ${listing.error}`);
          }
        }
        retiredByFamily.set(scriptName, retired);
      }
      if (isRetiredVersion(retiredByFamily.get(scriptName) ?? [], version)) found.push({ scriptName, version });
    }
    return found;
  } catch (error) {
    console.error("Apply: could not check the run for retired versions:", error);
    return [];
  }
}
