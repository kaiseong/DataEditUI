/** The route, rather than a browser-wide preference, owns the working dataset. */
export function datasetIdFromRoute(pathname: string, search: string): string {
  const match = pathname.match(/^\/datasets\/([^/]+)(?:\/|$)/);
  if (match) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return "";
    }
  }
  return new URLSearchParams(search).get("dataset") ?? "";
}

export function datasetOverviewPath(datasetId: string): string {
  return `/datasets/${encodeURIComponent(datasetId)}`;
}

/**
 * The same page for another dataset: `/datasets/a/curate` → `/datasets/b/curate`.
 * Anything that is not a dataset route falls back to the overview.
 */
export function datasetSiblingPath(
  pathname: string,
  datasetId: string,
): string {
  const match = pathname.match(/^\/datasets\/[^/]+((?:\/[^/?#]+)*)\/?$/);
  return `${datasetOverviewPath(datasetId)}${match?.[1] ?? ""}`;
}

export function datasetWorkflowHref(path: string, datasetId: string): string {
  const [pathname, search = ""] = path.split("?");
  const parameters = new URLSearchParams(search);
  if (datasetId) parameters.set("dataset", datasetId);
  else parameters.delete("dataset");
  const query = parameters.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function validationRecordPath(
  datasetId: string,
  jobId?: string,
): string {
  const parameters = new URLSearchParams({ dataset: datasetId });
  if (jobId) parameters.set("job", jobId);
  return `/validate?${parameters}`;
}

/** The job record page searched for one job, every user's. */
export function jobRecordPath(jobId: string): string {
  return `/jobs?${new URLSearchParams({ q: jobId })}`;
}

/** The job record page narrowed to the jobs that read one dataset. */
export function datasetJobsPath(datasetId: string): string {
  return `/jobs?${new URLSearchParams({ dataset: datasetId })}`;
}
