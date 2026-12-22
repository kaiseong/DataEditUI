/** One part of a Hugging Face repository id (an organization or a name). */
const REPO_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

/**
 * First path parts this site serves itself: `/<org>/<name>` with one of them
 * would open a workbench page or the API, not the viewer.
 */
const RESERVED_ORGS = new Set([
  "_next",
  "api",
  "augment",
  "datasets",
  "deliver",
  "explore",
  "jobs",
  "library",
  "merge",
  "profiles",
  "validate",
  "viewer",
]);

/**
 * The viewer's address for a Hugging Face dataset typed as `org/name` or
 * pasted as its page address (https://huggingface.co/datasets/org/name/...);
 * null when the text names no dataset.
 */
export function hfViewerPath(input: string): string | null {
  const text = input.trim();
  const page = text.match(
    /^(?:https?:\/\/)?(?:www\.)?(?:huggingface|hf)\.co\/datasets\/([^?#]*)/i,
  );
  const parts = (page ? page[1] : text).split("/");
  // A typed id is exactly org/name; a page address may go on (/tree/main).
  if (!page && parts.length !== 2) return null;
  const [org = "", name = ""] = parts;
  if (!REPO_PART.test(org) || !REPO_PART.test(name)) return null;
  if (RESERVED_ORGS.has(org.toLowerCase())) return null;
  return `/${org}/${name}`;
}
